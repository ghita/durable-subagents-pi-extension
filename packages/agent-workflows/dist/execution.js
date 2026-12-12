import { loadTrustedProjectWorkflowDefinitions } from "./project-workflows.js";
/** Create the AbortError exposed when the workflow's signal has been aborted. */
function abortError(signal) {
    const reason = signal.reason;
    const message = hasMessage(reason) ? reason.message : "The workflow run was cancelled.";
    return new DOMException(message, "AbortError");
}
/** Create a TypeError carrying a stable workflow-specific failure code. */
function codedError(message, code) {
    return Object.assign(new TypeError(message), { code });
}
/** Return whether a JSON value is a plain object rather than an array or primitive. */
function isJsonObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
}
/** Narrow an unknown value to an object with a string `message` property. */
function hasMessage(value) {
    return value !== null && typeof value === "object" && "message" in value && typeof value.message === "string";
}
/** Narrow an unknown value to an object with a string workflow failure code. */
function hasFailureCode(value) {
    return value !== null && typeof value === "object" && "code" in value && typeof value.code === "string";
}
/** Type guard for untrusted values expected to be strings. */
function isString(value) {
    return typeof value === "string";
}
/** Validate the report values accepted from a workflow backend. */
function isReport(value) {
    return value === null || isString(value);
}
/** Recursively check JSON compatibility, rejecting cycles and non-finite numbers. */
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
/** Deep-copy a validated JSON value into arrays and plain objects. */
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
/** Validate and copy an untrusted workflow argument or result, throwing with its label if invalid. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Validate workflow inputs and returns before crossing the JSON boundary.
function validateJson(value, label) {
    if (!isJsonValue(value)) {
        throw new TypeError(`${label} must be a JSON-compatible value.`);
    }
    return copyJson(value);
}
/** Validate the exact `{ presetId, label? }` options accepted by `ctx.agent`. */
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
/** Validate an untrusted `ctx.agent` call and normalize away an omitted label. */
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
/** Decide whether a failure must escape `ctx.parallel` instead of becoming a null result. */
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
/**
 * Mirror a promise while also rejecting promptly if the signal aborts.
 *
 * The original promise is not cancelled; its eventual settlement is ignored if abort wins.
 * The abort listener is removed when either outcome settles the wrapper.
 */
function withAbort(promise, signal) {
    if (signal.aborted) {
        return Promise.reject(abortError(signal));
    }
    return new Promise((resolve, reject) => {
        /** Detach the abort listener after either outcome settles the wrapper. */
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        /** Reject the wrapper if cancellation wins the race against the original promise. */
        const onAbort = () => { cleanup(); reject(abortError(signal)); };
        signal.addEventListener("abort", onAbort, { once: true });
        /** Forward a fulfilled value to the wrapper and detach the abort listener. */
        const resolveValue = (value) => { cleanup(); resolve(value); };
        /** Forward the original rejection reason to the wrapper unchanged. */
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Forward the rejected backend promise unchanged.
        const rejectReason = (error) => { cleanup(); reject(error); };
        promise.then(resolveValue, rejectReason);
    });
}
/** Wrap a backend start failure with a stable code while preserving the original cause. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Preserve the original backend rejection as the failure cause.
function failedStart(error) {
    return Object.assign(new Error(`Workflow backend failed to start a run: ${error instanceof Error ? error.message : String(error)}`, { cause: error }), {
        code: "workflow_backend_start_failure",
    });
}
/**
 * Load and run one trusted project workflow using the host-provided backend.
 *
 * Validates JSON arguments and results, exposes agent/parallel helpers to the workflow,
 * and cancels outstanding backend runs when execution finishes or the signal aborts.
 *
 * @param options Project and approval directories, backend, workflow name, optional JSON arguments, and optional cancellation signal.
 * @returns The selected workflow name and its JSON-compatible result (or `undefined`).
 * @throws If the workflow is missing/untrusted, inputs or outputs are invalid, execution fails, or the signal aborts.
 */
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
    /** Cancel a backend handle at most once and suppress unobserved cancellation rejections. */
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
    /** Cancel accepted and still-starting runs, then surface a cancellation failure if any occurred. */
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
    /** Start one backend run, validate its report, and track its handle for cancellation on failure or workflow cleanup. */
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
    /** Validate and deduplicate one agent call, sharing identical in-flight or successful outcomes in this invocation. */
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
    /** Run workflow thunks concurrently and return results in input order, nulling ordinary failures and propagating fatal ones. */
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