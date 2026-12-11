import { loadTrustedProjectWorkflowDefinitions } from "./project-workflows.js";
function abortError(signal) {
    const reason = signal.reason;
    const message = hasMessage(reason) ? reason.message : "The workflow run was cancelled.";
    return new DOMException(message, "AbortError");
}
function codedError(message, code) {
    return Object.assign(new TypeError(message), { code });
}
function isJsonObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
}
function hasMessage(value) {
    return value !== null && typeof value === "object" && "message" in value && typeof value.message === "string";
}
function hasFailureCode(value) {
    return value !== null && typeof value === "object" && "code" in value && typeof value.code === "string";
}
function isString(value) {
    return typeof value === "string";
}
function isReport(value) {
    return value === null || isString(value);
}
function isJsonValue(value, seen = new Set()) {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return true;
    }
    if (typeof value === "number") {
        return Number.isFinite(value);
    }
    if (typeof value !== "object" || seen.has(value)) {
        return false;
    }
    seen.add(value);
    let valid;
    if (Array.isArray(value)) {
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Array contents are untrusted JSON candidates recursively validated below.
        valid = value.every((item) => isJsonValue(item, seen));
    }
    else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Object values are untrusted JSON candidates recursively validated below.
        valid = Object.values(value).every((item) => isJsonValue(item, seen));
    }
    else {
        valid = false;
    }
    seen.delete(value);
    return valid;
}
function copyJson(value) {
    if (Array.isArray(value)) {
        return value.map((item) => copyJson(item));
    }
    if (isJsonObject(value)) {
        const copied = {};
        for (const key of Object.keys(value)) {
            Object.defineProperty(copied, key, { value: copyJson(value[key]), enumerable: true, writable: true, configurable: true });
        }
        return copied;
    }
    return value;
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Validate workflow inputs and returns before crossing the JSON boundary.
function validateJson(value, label) {
    if (!isJsonValue(value)) {
        throw new TypeError(`${label} must be a JSON-compatible value.`);
    }
    return copyJson(value);
}
function isAgentOptions(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value) || !("presetId" in value)) {
        return false;
    }
    if (!isString(value.presetId) || !/^\S(?:[\s\S]*\S)?$/.test(value.presetId)) {
        return false;
    }
    if ("label" in value && value.label !== undefined && (!isString(value.label) || !/\S/.test(value.label))) {
        return false;
    }
    return Object.keys(value).every((key) => key === "presetId" || key === "label");
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Dynamically loaded workflow JavaScript can violate TypeScript declarations.
function validateAgent(prompt, value) {
    if (!isString(prompt) || !/\S/.test(prompt)) {
        throw codedError("ctx.agent needs a non-empty prompt.", "workflow_invalid_arguments");
    }
    if (!isAgentOptions(value)) {
        throw codedError("ctx.agent needs { presetId, label? } options.", "workflow_invalid_arguments");
    }
    const options = value.label === undefined ? { presetId: value.presetId } : { presetId: value.presetId, label: value.label };
    return { prompt, options };
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Backend rejections are untrusted host errors classified by the backend.
function isFatalFailure(error, backend, signal) {
    if (signal.aborted) {
        return true;
    }
    if (hasFailureCode(error) && (error.code === "workflow_invalid_arguments" || error.code === "workflow_backend_start_failure")) {
        return true;
    }
    return backend.isFatalError?.(error) ?? false;
}
function withAbort(promise, signal) {
    if (signal.aborted) {
        return Promise.reject(abortError(signal));
    }
    return new Promise((resolve, reject) => {
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        const onAbort = () => { cleanup(); reject(abortError(signal)); };
        signal.addEventListener("abort", onAbort, { once: true });
        const resolveValue = (value) => { cleanup(); resolve(value); };
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Forward the rejected backend promise unchanged.
        const rejectReason = (error) => { cleanup(); reject(error); };
        promise.then(resolveValue, rejectReason);
    });
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Preserve the original backend rejection as the failure cause.
function failedStart(error) {
    return Object.assign(new Error(`Workflow backend failed to start a run: ${error instanceof Error ? error.message : String(error)}`, { cause: error }), {
        code: "workflow_backend_start_failure",
    });
}
export async function runProjectWorkflow(options) {
    const { projectDirectory, approvalDirectory, backend, workflowName } = options;
    if (workflowName.trim() === "") {
        throw new Error("A workflow name is required.");
    }
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted) {
        throw abortError(signal);
    }
    const args = validateJson(options.args === undefined ? {} : options.args, "Workflow arguments");
    const workflows = await loadTrustedProjectWorkflowDefinitions(projectDirectory, approvalDirectory);
    if (signal.aborted) {
        throw abortError(signal);
    }
    const definition = workflows.find((candidate) => candidate.name === workflowName);
    if (definition === undefined) {
        throw new Error(`No trusted project workflow named "${workflowName}" was found. List the project workflows to inspect available workflows.`);
    }
    const outcomes = new Map();
    const outstanding = new Set();
    const pendingStarts = new Set();
    const cancellations = new WeakMap();
    const cancelRun = (handle) => {
        const existing = cancellations.get(handle);
        if (existing !== undefined) {
            return existing;
        }
        const cancellation = Promise.resolve().then(() => handle.cancel());
        cancellations.set(handle, cancellation);
        void cancellation.catch(() => undefined);
        return cancellation;
    };
    const cancelOutstanding = async () => {
        const accepted = [...outstanding].map(async (handle) => {
            try {
                await cancelRun(handle);
            }
            finally {
                outstanding.delete(handle);
            }
        });
        const starting = [...pendingStarts].map(async (start) => {
            let handle;
            try {
                handle = await start;
            }
            catch {
                return;
            }
            outstanding.add(handle);
            try {
                await cancelRun(handle);
            }
            finally {
                outstanding.delete(handle);
            }
        });
        const results = await Promise.allSettled([...accepted, ...starting]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure !== undefined) {
            throw failure.reason;
        }
    };
    const executeAgent = async (prompt, agentOptions) => {
        if (signal.aborted) {
            throw abortError(signal);
        }
        const start = Promise.resolve().then(() => backend.start(prompt, agentOptions, signal));
        pendingStarts.add(start);
        let handle;
        try {
            try {
                handle = await start;
            }
            catch (error) {
                if (signal.aborted) {
                    throw abortError(signal);
                }
                throw failedStart(error);
            }
            finally {
                pendingStarts.delete(start);
            }
            outstanding.add(handle);
            if (signal.aborted) {
                throw abortError(signal);
            }
            const report = await withAbort(handle.waitForReport(), signal);
            if (signal.aborted) {
                throw abortError(signal);
            }
            if (!isReport(report)) {
                throw new TypeError("Workflow backend reports must be text or null.");
            }
            outstanding.delete(handle);
            return report;
        }
        catch (error) {
            if (signal.aborted) {
                throw abortError(signal);
            }
            if (handle !== undefined) {
                await cancelRun(handle);
                outstanding.delete(handle);
            }
            throw error;
        }
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Dynamically loaded workflow JS can violate the declared context types.
    const agent = (prompt, rawOptions) => {
        const validated = validateAgent(prompt, rawOptions);
        const agentOptions = validated.options;
        const key = JSON.stringify([validated.prompt, agentOptions.presetId, agentOptions.label ?? null]);
        const existing = outcomes.get(key);
        if (existing !== undefined) {
            return existing;
        }
        const outcome = executeAgent(validated.prompt, agentOptions);
        outcomes.set(key, outcome);
        void outcome.catch(() => { if (outcomes.get(key) === outcome) {
            outcomes.delete(key);
        } });
        return outcome;
    };
    const parallel = async (calls) => {
        const values = await withAbort(Promise.all(calls.map(async (call) => {
            try {
                return { value: await call() };
            }
            catch (error) {
                if (signal.aborted || isFatalFailure(error, backend, signal)) {
                    return { value: null, error };
                }
                return { value: null };
            }
        })), signal);
        const fatal = values.find((value) => value.error !== undefined);
        if (fatal !== undefined) {
            throw fatal.error;
        }
        if (signal.aborted) {
            throw abortError(signal);
        }
        return values.map(({ value }) => value);
    };
    const context = { signal, agent, parallel };
    try {
        const returned = await withAbort(Promise.resolve(definition.run(args, context)), signal);
        if (returned === undefined) {
            return { workflowName, result: undefined };
        }
        return { workflowName, result: validateJson(returned, `Result from workflow "${workflowName}"`) };
    }
    finally {
        await cancelOutstanding();
    }
}
//# sourceMappingURL=execution.js.map