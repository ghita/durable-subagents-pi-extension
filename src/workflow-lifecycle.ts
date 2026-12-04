import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowDefinition } from "./project-workflows.ts";
import { loadApprovedProjectWorkflow } from "./project-workflows.ts";
import type { ProjectWorkflowHost, WorkflowRunOutcome } from "./workflow-execution.ts";
import { formatWorkflowResult, parseWorkflowRunArguments, runProjectWorkflow } from "./workflow-execution.ts";
import { durableDatabasePath, requireSessionFile } from "./storage-path.ts";

export type WorkflowRunStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** The entire persisted record for one workflow run; transient progress and results are deliberately excluded. */
export interface WorkflowRunRecord {
	runId: string;
	workflowName: string;
	workflowHash: string;
	involvedAgents: string[];
	status: WorkflowRunStatus;
}

const STATUSES = new Set<WorkflowRunStatus>(["running", "completed", "failed", "cancelled", "interrupted"]);
const RUN_FIELDS = ["involvedAgents", "runId", "status", "workflowHash", "workflowName"] as const;

export function workflowRunManifestPath(sessionFile: string | undefined): string {
	const transcript = requireSessionFile(sessionFile);
	const name = basename(transcript, extname(transcript));
	return join(dirname(durableDatabasePath(transcript)), `${name}.workflow-runs.json`);
}

export async function workflowRunManifestExists(sessionFile: string | undefined): Promise<boolean> {
	try {
		await access(workflowRunManifestPath(sessionFile));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function parseManifest(value: unknown): WorkflowRunRecord[] {
	if (!Array.isArray(value)) throw new Error("Workflow run manifest has an invalid format.");
	return value.map((raw) => {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Workflow run manifest has an invalid run entry.");
		const record = raw as Record<string, unknown>;
		if (JSON.stringify(Object.keys(record).sort()) !== JSON.stringify(RUN_FIELDS)) {
			throw new Error("Workflow run manifest contains unsupported fields.");
		}
		if (typeof record.runId !== "string" || record.runId === "" ||
			typeof record.workflowName !== "string" || record.workflowName === "" ||
			typeof record.workflowHash !== "string" || !/^[a-f0-9]{64}$/.test(record.workflowHash) ||
			!Array.isArray(record.involvedAgents) || !record.involvedAgents.every((name) => typeof name === "string") ||
			typeof record.status !== "string" || !STATUSES.has(record.status as WorkflowRunStatus)) {
			throw new Error("Workflow run manifest has an invalid run entry.");
		}
		return {
			runId: record.runId,
			workflowName: record.workflowName,
			workflowHash: record.workflowHash,
			involvedAgents: [...new Set(record.involvedAgents as string[])],
			status: record.status as WorkflowRunStatus,
		};
	});
}

/** A workflow-owned, atomic JSON manifest separate from managed-agent Durable documents. */
export class WorkflowRunStore {
	readonly path: string;
	#tail: Promise<void> = Promise.resolve();

	constructor(sessionFile: string | undefined) {
		this.path = workflowRunManifestPath(sessionFile);
	}

	#serial<T>(action: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(action, action);
		this.#tail = result.then(() => undefined, () => undefined);
		return result;
	}

	async #read(): Promise<WorkflowRunRecord[]> {
		try {
			return parseManifest(JSON.parse(await readFile(this.path, "utf8")) as unknown);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async #write(records: readonly WorkflowRunRecord[]): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			await rename(temporary, this.path);
		} finally {
			await unlink(temporary).catch(() => undefined);
		}
	}

	flush(): Promise<void> {
		return this.#tail;
	}

	list(): Promise<WorkflowRunRecord[]> {
		return this.#serial(async () => (await this.#read()).map((record) => ({ ...record, involvedAgents: [...record.involvedAgents] })));
	}

	get(runId: string): Promise<WorkflowRunRecord | undefined> {
		return this.#serial(async () => {
			const record = (await this.#read()).find((run) => run.runId === runId);
			return record === undefined ? undefined : { ...record, involvedAgents: [...record.involvedAgents] };
		});
	}

	create(workflowName: string, workflowHash: string): Promise<WorkflowRunRecord> {
		return this.#serial(async () => {
			const records = await this.#read();
			const record: WorkflowRunRecord = {
				runId: randomUUID(), workflowName, workflowHash, involvedAgents: [], status: "running",
			};
			records.push(record);
			await this.#write(records);
			return { ...record, involvedAgents: [] };
		});
	}

	addAgent(runId: string, name: string): Promise<void> {
		return this.#serial(async () => {
			const records = await this.#read();
			const record = records.find((run) => run.runId === runId);
			if (record === undefined) throw new Error(`Workflow run "${runId}" was not found.`);
			if (record.status !== "running") throw new Error(`Workflow run "${runId}" is no longer running.`);
			if (!record.involvedAgents.includes(name)) {
				record.involvedAgents.push(name);
				await this.#write(records);
			}
		});
	}

	setStatus(runId: string, status: WorkflowRunStatus): Promise<WorkflowRunRecord> {
		return this.#serial(async () => {
			const records = await this.#read();
			const record = records.find((run) => run.runId === runId);
			if (record === undefined) throw new Error(`Workflow run "${runId}" was not found.`);
			if (record.status === "running") {
				record.status = status;
				await this.#write(records);
			}
			return { ...record, involvedAgents: [...record.involvedAgents] };
		});
	}
}

export interface WorkflowLifecycleOptions {
	sessionFile: string;
	cwd: string;
	agentDirectory: string;
	host: ProjectWorkflowHost;
	pi: ExtensionAPI;
	ui: ExtensionUIContext;
}

interface ActiveWorkflowRun {
	controller: AbortController;
	terminal: boolean;
}

function statusText(status: WorkflowRunStatus): string {
	return status[0]!.toUpperCase() + status.slice(1);
}

function formatRun(record: WorkflowRunRecord): string {
	const agents = record.involvedAgents.length === 0 ? "none" : record.involvedAgents.join(", ");
	return `${record.runId} — ${record.workflowName} — ${record.status}; agents: ${agents}`;
}

/** Owns asynchronous execution, user-visible completion delivery, cancellation, and restart recovery. */
export class WorkflowLifecycle {
	readonly store: WorkflowRunStore;
	readonly #options: WorkflowLifecycleOptions;
	readonly #active = new Map<string, ActiveWorkflowRun>();
	#initialized = false;
	#initializing: Promise<void> | undefined;

	constructor(options: WorkflowLifecycleOptions) {
		this.#options = options;
		this.store = new WorkflowRunStore(options.sessionFile);
	}

	async initialize(): Promise<void> {
		if (this.#initialized) return;
		if (this.#initializing !== undefined) return this.#initializing;
		this.#initializing = this.#recoverUnfinished();
		try {
			await this.#initializing;
			this.#initialized = true;
		} finally {
			this.#initializing = undefined;
		}
	}

	async start(rawArguments: string): Promise<string> {
		await this.initialize();
		const { workflowName, args } = parseWorkflowRunArguments(rawArguments, "start");
		const loaded = await loadApprovedProjectWorkflow(this.#options.cwd, this.#options.agentDirectory, workflowName);
		const record = await this.store.create(workflowName, loaded.workflowHash);
		const active: ActiveWorkflowRun = { controller: new AbortController(), terminal: false };
		this.#active.set(record.runId, active);
		void new Promise<void>((resolve) => setImmediate(resolve))
			.then(() => this.#execute(record, loaded.definition, args, active));
		return `Started workflow "${workflowName}"; run ID: ${record.runId}. Use /workflows status ${record.runId} or /workflows cancel ${record.runId}.`;
	}

	async runs(): Promise<string> {
		await this.initialize();
		const records = await this.store.list();
		return records.length === 0 ? "No workflow runs for this session." : `Workflow runs:\n${records.map(formatRun).join("\n")}`;
	}

	async status(runId: string): Promise<string> {
		await this.initialize();
		const record = await this.store.get(runId);
		if (record === undefined) throw new Error(`Workflow run "${runId}" was not found.`);
		return `Workflow run ${record.runId}: ${statusText(record.status)}; workflow ${record.workflowName}; hash ${record.workflowHash}; involved agents: ${record.involvedAgents.length === 0 ? "none" : record.involvedAgents.join(", ")}.`;
	}

	async cancel(runId: string): Promise<string> {
		await this.initialize();
		const record = await this.store.get(runId);
		if (record === undefined) throw new Error(`Workflow run "${runId}" was not found.`);
		if (record.status !== "running") return `Workflow run ${runId} is already ${record.status}.`;
		const active = this.#active.get(runId);
		if (active === undefined) {
			await this.#recoverOne(record);
			return `Workflow run ${runId} was not active in this process and is now interrupted.`;
		}
		if (active.terminal) return `Workflow run ${runId} is already finishing.`;
		active.terminal = true;
		active.controller.abort(new DOMException("Cancelled by the user.", "AbortError"));
		const stopErrors = await this.#stopAgents(record.involvedAgents);
		await this.store.setStatus(runId, "cancelled");
		return stopErrors.length === 0
			? `Cancelled workflow run ${runId}; stopped involved agents: ${record.involvedAgents.length === 0 ? "none" : record.involvedAgents.join(", ")}.`
			: `Cancelled workflow run ${runId}; stop errors: ${stopErrors.join("; ")}`;
	}

	/** Abort in-memory work during extension reload; the next manager persists interruption and stops agents. */
	async abortForExtensionRestart(): Promise<void> {
		for (const active of this.#active.values()) {
			active.terminal = true;
			active.controller.abort(new DOMException("The extension was reloaded.", "AbortError"));
		}
		// Let any in-flight manifest update finish before the replacement manager recovers it.
		await this.store.flush();
	}

	async interruptAll(): Promise<void> {
		const records = await this.store.list();
		for (const record of records.filter((run) => run.status === "running")) {
			const active = this.#active.get(record.runId);
			if (active !== undefined) {
				active.terminal = true;
				active.controller.abort(new DOMException("The workflow was interrupted by session shutdown.", "AbortError"));
			}
			await this.#recoverOne(record);
		}
	}

	async #recoverUnfinished(): Promise<void> {
		const records = await this.store.list();
		for (const record of records.filter((run) => run.status === "running")) await this.#recoverOne(record);
	}

	async #recoverOne(record: WorkflowRunRecord): Promise<void> {
		const active = this.#active.get(record.runId);
		if (active !== undefined) {
			active.terminal = true;
			active.controller.abort(new DOMException("The workflow was interrupted.", "AbortError"));
		}
		const stopErrors = await this.#stopAgents(record.involvedAgents);
		await this.store.setStatus(record.runId, "interrupted");
		if (stopErrors.length > 0) this.#notify(`Could not stop every agent for interrupted workflow ${record.runId}: ${stopErrors.join("; ")}`, "error");
	}

	async #stopAgents(names: readonly string[]): Promise<string[]> {
		const errors: string[] = [];
		for (const name of names) {
			try { await this.#options.host.service.stop(name); }
			catch (error) { errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
		}
		return errors;
	}

	#notify(message: string, type: "info" | "warning" | "error"): void {
		try { this.#options.ui.notify(message, type); }
		catch { /* The originating UI may already be detached. */ }
	}

	async #execute(
		record: WorkflowRunRecord,
		definition: WorkflowDefinition,
		args: unknown,
		active: ActiveWorkflowRun,
	): Promise<void> {
		let outcome: WorkflowRunOutcome;
		try {
			outcome = await runProjectWorkflow({
				cwd: this.#options.cwd,
				agentDirectory: this.#options.agentDirectory,
				host: this.#options.host,
				workflowName: record.workflowName,
				args,
				definition,
				signal: active.controller.signal,
				stopInvolvedAgentsOnAbort: false,
				onAgentInvolved: async (name) => {
					if (active.terminal || active.controller.signal.aborted) throw active.controller.signal.reason;
					await this.store.addAgent(record.runId, name);
					if (active.terminal || active.controller.signal.aborted) {
						await this.#options.host.service.stop(name).catch(() => undefined);
						throw active.controller.signal.reason;
					}
				},
				onProgress: (kind, message) => {
					if (!active.terminal) this.#notify(`[Workflow ${record.workflowName} · ${record.runId}] ${kind}: ${message}`, "info");
				},
			});
		} catch (error) {
			if (!active.terminal) {
				active.terminal = true;
				await this.store.setStatus(record.runId, "failed").catch(() => undefined);
				this.#notify(`Workflow run ${record.runId} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			this.#active.delete(record.runId);
			return;
		}

		if (active.terminal || active.controller.signal.aborted) {
			this.#active.delete(record.runId);
			return;
		}
		active.terminal = true;
		try {
			this.#options.pi.sendMessage({
				customType: "project-workflow-result",
				content: formatWorkflowResult(outcome),
				display: true,
				details: { runId: record.runId, workflowName: record.workflowName },
			}, { triggerTurn: true, deliverAs: "steer" });
			await this.store.setStatus(record.runId, "completed");
		} catch (error) {
			await this.store.setStatus(record.runId, "failed").catch(() => undefined);
			this.#notify(`Workflow run ${record.runId} completed but result delivery failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		} finally {
			this.#active.delete(record.runId);
		}
	}
}
