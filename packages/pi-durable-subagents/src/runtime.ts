import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, Extension, HarnessOptions, HarnessSettings, ModelRef, Storage } from '@earendil-works/pi-durable';
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { ManagedAgentService } from "./service.ts";
import { SubagentTasksExtension } from "./tasks.ts";
import { MANAGED_AGENTS_DOCUMENT_VERSION, ManagedAgentsDoc } from "./state.ts";

/** Configuration for opening a managed-agent runtime. */
export interface OpenManagedAgentRuntimeOptions {
	/** Durable storage ownership transfers to `openManagedAgentRuntime`; the runtime closes it. */
	storage: Storage;
	/** Durable-native model catalog or a getter that returns the current catalog. */
	models: HarnessOptions["models"];
	/** Builds the host's Durable execution environment for each conversation. */
	env: NonNullable<HarnessOptions["env"]>;
	/** Optional host-owned telemetry context. The host remains responsible for exporter lifecycle. */
	telemetry?: HarnessOptions["telemetry"];
	/** Additional host-owned extension definitions, registered but not selected by default. */
	extensions?: ReadonlyArray<Extension>;
	/** Optional Durable root-agent configuration, including a Durable-native model reference. */
	rootAgent?: AgentChange;
	/** Harness policy other than extensions, whose defaults are managed by this runtime. */
	settings?: Omit<HarnessSettings, "extensions">;
	/** Default working directory for managed conversations when one is not supplied in agent config. */
	cwd?: string;
}

/** Runtime-owned extensions registered with Durable and available for agent configuration. */
export interface ManagedAgentExtensions {
	/** Durable Coding Tools extension selected by default for managed agents. */
	codingTools: typeof CodingTools;
	/** Runtime-owned Code Mode extension, registered but not selected by default. */
	codeMode: Extension;
	/** Extra extensions supplied by the host, registered but not selected by default. */
	additional: ReadonlyArray<Extension>;
}

/** Handles and services returned by {@link openManagedAgentRuntime}. */
export interface ManagedAgentRuntime {
	/** High-level API for spawning, messaging, stopping, and querying managed agents. */
	service: ManagedAgentService;
	/** Borrowed Durable harness. It is owned by this runtime and must not be closed by the host. */
	harness: Awaited<ReturnType<typeof Harness.open>>;
	/** Borrowed root Durable conversation used to own managed-agent state and tasks. */
	root: Conversation;
	/** Runtime-owned and host-provided extensions available for native Durable agent selection. */
	extensions: ManagedAgentExtensions;
	/** Close the harness, transferred storage, and runtime-owned Code Mode sandbox. Safe to call more than once. */
	close(): Promise<void>;
}

const LEGACY_DOCUMENT_KIND = "app.durable-subagents";

function isStorageKey(property: PropertyKey, storage: Storage): property is keyof Storage {
	return typeof property === "string" && property in storage;
}

function isFunction(value: unknown): value is (...args: Array<unknown>) => void {
	return typeof value === "function";
}

/** Guard the caller-owned backend against Harness.open() cleanup followed by this wrapper's fallback cleanup. */
function transferStorage(storage: Storage): Storage {
	let closeResult: Promise<void> | undefined;

	const closeOnce: Storage["close"] = (context) => {
		closeResult ??= Promise.resolve().then(() => storage.close(context));

		return closeResult;
	};

	return new Proxy(storage, {
		get(target, property) {
			if (property === "close") {return closeOnce;}

			const value: unknown = isStorageKey(property, target) ? target[property] : undefined;

			return isFunction(value) ? value.bind(target) : value;
		},
	});
}

async function rejectLegacyDocument(storage: Storage, rootId: Conversation["id"]): Promise<void> {
	const record = await storage.findDocument({ kind: LEGACY_DOCUMENT_KIND, scope: { kind: "conversation", conversationId: rootId } }, "current", BACKGROUND_CONTEXT);

	if (record === undefined) {return;}

	const stored = await storage.document(record.id, "current", BACKGROUND_CONTEXT);

	if (stored?.version === 1) {
		throw new Error(
			`Found ${LEGACY_DOCUMENT_KIND} document version 1 for the managed-agent root. `
			+ "This runtime requires version 2 and deliberately does not migrate v1 state. "
			+ "Back up and remove or relocate this session's Durable sidecar, or use a runtime release that supports this document version.",
		);
	}

	if (stored !== undefined && stored.version !== MANAGED_AGENTS_DOCUMENT_VERSION) {
		throw new Error(`${LEGACY_DOCUMENT_KIND} document version ${stored.version} is unsupported; this runtime requires version ${MANAGED_AGENTS_DOCUMENT_VERSION}.`);
	}
}

/**
 * Open a Node.js managed-agent runtime backed by Durable.
 *
 * The runtime installs Coding Tools, Code Mode, and its reporter tasks. Coding Tools are selected by default;
 * additional extensions are registered but must be selected in an agent's Durable configuration.
 * Storage ownership transfers immediately, including when initialization fails. Close the returned runtime rather
 * than closing its borrowed `harness` or `root` handles directly.
 *
 * @param options Storage, model catalog, execution environment, and optional Durable runtime settings.
 * @returns The runtime service and borrowed Durable handles.
 * @throws If initialization fails, required configuration is missing, or the stored document version is unsupported.
 */
export async function openManagedAgentRuntime(options: OpenManagedAgentRuntimeOptions): Promise<ManagedAgentRuntime> {
	const storage = transferStorage(options.storage);
	let sandbox: CodemodeSandbox | undefined;
	let harness: Awaited<ReturnType<typeof Harness.open>> | undefined;
	let closed = false;

	try {
		sandbox = new CodemodeSandbox();
		const codeMode = createCodemodeExtension({ sandbox, models: false });
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(codeMode);
		registry.install(SubagentTasksExtension);
		const seen = new Set([CodingTools.name, codeMode.name, SubagentTasksExtension.name]);

		for (const extension of options.extensions ?? []) {
			if (seen.has(extension.name)) {throw new Error(`Additional Durable extension name "${extension.name}" is reserved or duplicated.`);}

			seen.add(extension.name);
			registry.install(extension);
		}

		if (options.telemetry === undefined) {
			harness = await Harness.open(storage, {
				models: options.models,
				registry,
				settings: { ...options.settings, extensions: [CodingTools] },
				env: options.env,
			}, BACKGROUND_CONTEXT);
		} else {
			harness = await Harness.open(storage, {
				models: options.models,
				registry,
				telemetry: options.telemetry,
				settings: { ...options.settings, extensions: [CodingTools] },
				env: options.env,
			}, BACKGROUND_CONTEXT);
		}

		const rootAgent: AgentChange = {
			...(options.rootAgent ?? {}),
			extensions: options.rootAgent?.extensions ?? [CodingTools],
		};

		const root = await harness.root(BACKGROUND_CONTEXT, { agent: rootAgent });
		await rejectLegacyDocument(storage, root.id);
		await root.commit(async (tx) => { await tx.doc(ManagedAgentsDoc, root.id); }, BACKGROUND_CONTEXT);

		const service = new ManagedAgentService({
			harness, root, cwd: options.cwd, models: options.models, telemetry: options.telemetry,
		});

		const openedHarness = harness;
		const runtimeSandbox = sandbox;

		harness.resume();

		return {
			service, harness, root,
			extensions: { codingTools: CodingTools, codeMode, additional: options.extensions ?? [] },
			async close() {
				if (closed) {return;}

				closed = true;

				try { await openedHarness.close(BACKGROUND_CONTEXT); }
				finally { await runtimeSandbox.close(); }
			},
		};
	} catch (error) {
		// The original initialization error is more useful than cleanup errors, but every owned resource is attempted.
		try {
			if (harness !== undefined) {await harness.close(BACKGROUND_CONTEXT);}
			else {await storage.close(BACKGROUND_CONTEXT);}
		} catch { /* preserve the initialization failure */ }

		try { await sandbox?.close(); } catch { /* preserve the initialization failure */ }

		throw error;
	}
}

export type { ModelRef };
