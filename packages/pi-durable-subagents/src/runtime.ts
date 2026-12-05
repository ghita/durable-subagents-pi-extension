import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, Extension, HarnessOptions, HarnessSettings, ModelRef, Storage } from '@earendil-works/pi-durable';
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { ManagedAgentService } from "./service.ts";
import { SubagentTasksExtension } from "./tasks.ts";
import { MANAGED_AGENTS_DOCUMENT_VERSION, ManagedAgentsDoc } from "./state.ts";

export interface OpenManagedAgentRuntimeOptions {
	/** Ownership transfers to open() immediately; close() will close the Harness and this storage. */
	storage: Storage;
	/** Durable-native model catalog or a getter that returns the current catalog. */
	models: HarnessOptions["models"];
	/** Builds the host's Durable execution environment for each conversation. */
	env: NonNullable<HarnessOptions["env"]>;
	/** Optional host-owned telemetry context. The host remains responsible for exporter lifecycle. */
	telemetry?: HarnessOptions["telemetry"];
	/** Additional host-owned extension definitions, registered but not selected by default. */
	extensions?: ReadonlyArray<Extension>;
	/** Optional Durable root agent configuration, including a Durable-native model reference. */
	rootAgent?: AgentChange;
	/** Harness policy other than extension defaults, which are runtime-owned. */
	settings?: Omit<HarnessSettings, "extensions">;
	cwd?: string;
}

export interface ManagedAgentRuntime {
	service: ManagedAgentService;
	/** Borrowed native handles. They and the transferred storage are owned by this runtime and must not be closed by the host. */
	harness: Awaited<ReturnType<typeof Harness.open>>;
	root: Conversation;
	/** Runtime-owned extensions are exposed for native Durable agent selection. */
	extensions: { codingTools: typeof CodingTools; codeMode: Extension; additional: ReadonlyArray<Extension> };
	close(): Promise<void>;
}

const LEGACY_DOCUMENT_KIND = "app.durable-subagents";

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

			const value: unknown = typeof property === "string" && property in target
				// SAFETY: Property is constrained to a key of the Storage interface.
				? target[property as keyof Storage]
				: undefined;

			return typeof value === "function" ? value.bind(target) : value;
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
 * Open the Node.js managed-agent runtime. Passing storage transfers its ownership even when initialization rejects.
 * The root and Harness returned here are borrowed handles; close only the runtime.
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

		harness.resume();

		return {
			service, harness, root,
			extensions: { codingTools: CodingTools, codeMode, additional: options.extensions ?? [] },
			async close() {
				if (closed) {return;}

				closed = true;

				try { await harness!.close(BACKGROUND_CONTEXT); }
				finally { await sandbox!.close(); }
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
