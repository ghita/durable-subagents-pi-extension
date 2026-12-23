import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ActivityEventState } from './activity-feed.ts';
import type { ActivityEvent, AgentActivity } from './activity-feed.ts';

const execFileAsync = promisify(execFile);

export type HcCommandRunner = (args: ReadonlyArray<string>) => Promise<string>;

async function defaultHcCommand(args: ReadonlyArray<string>): Promise<string> {
	const { stdout } = await execFileAsync("hc", [...args], {
		encoding: "utf8",
		timeout: 5000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});

	return stdout;
}

const rendererPath = fileURLToPath(new URL("./herdr-pane-renderer.mjs", import.meta.url));
const requireFromExtension = createRequire(import.meta.url);
const rendererTypeboxUrl = pathToFileURL(requireFromExtension.resolve("typebox")).href;
const rendererTypeboxValueUrl = pathToFileURL(requireFromExtension.resolve("typebox/value")).href;
const OWNER_LABEL = "durable-subagents-observer";
const AGENT_LABEL = "durable-subagents-agent";
const IDLE_SINCE_LABEL = "durable-subagents-idle-since";
const IDLE_RETENTION_LIMIT = 3;
const HEALTH_INTERVAL_MS = 1000;
const HEALTH_FAILURE_LIMIT = 2;

type Terminal = { name?: string; id?: string; address?: string; terminal_id?: string; labels?: Record<string, string> };


type RendererRequest = { id: string; type: "ping" | "reset" | "append"; text?: string };

const TerminalSchema = Type.Object({
	name: Type.Optional(Type.String()),
	id: Type.Optional(Type.String()),
	address: Type.Optional(Type.String()),
	terminal_id: Type.Optional(Type.String()),
	labels: Type.Optional(Type.Record(Type.String(), Type.String())),
}, { additionalProperties: true });

const TerminalArraySchema = Type.Array(TerminalSchema);

const TerminalResponseSchema = Type.Object({
	terminals: Type.Optional(Type.Unknown()),
	result: Type.Optional(Type.Unknown()),
}, { additionalProperties: true });

const RendererResponseSchema = Type.Object({
	ok: Type.Optional(Type.Unknown()),
	error: Type.Optional(Type.Unknown()),
}, { additionalProperties: true });

const StringSchema = Type.String();

type Renderer = { name: string; path: string; conversationId: ConversationId; agent: AgentActivity; idleSince?: number; failedPings: number };

interface ActivityFeed {
	subscribe(callback: (event: ActivityEvent) => void | Promise<void>): { snapshot: ActivityEvent; unsubscribe(): void };
}

/** Produce the stable, fixed-width identifier used in HC-safe labels and IPC endpoints. */
function hash(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 20); }

function agentHash(agentName: string): string { return hash(agentName); }

/** Derive the local IPC endpoint shared by the Pi-side observer and one renderer. */
function socketPath(parent: string, agent: string): string {
	const suffix = hash(`${parent}\0${agent}`);

	return process.platform === "win32" ? `\\\\.\\pipe\\dsa-hc-${suffix}` : join(tmpdir(), `dsa-hc-${suffix}.sock`);
}

/** HC names are capped at 32 characters and permit only lowercase letters, digits, hyphens, and underscores. */
function terminalName(parent: string, agent: string): string {
	const slug = agent.normalize("NFKD").toLowerCase().replaceAll(/[^a-z0-9_-]+/g, "-").replaceAll(/^[-_]+|[-_]+$/g, "") || "agent";
	const suffix = hash(`${parent}\0${agent}`).slice(0, 10);

	return `dsa-${slug.slice(0, 17)}-${suffix}`;
}

/** Name used by the initial observer release; recognize it to avoid orphaning owned renderers on upgrade. */
function legacyTerminalName(parent: string, agent: string): string { return `dsa-${hash(`${parent}\0${agent}`)}`; }

/** Normalize the JSON shapes returned by HC terminal inventory commands. */
function parseTerminals(output: string): Array<Terminal> {
	// SAFETY: Preserve the validated boundary type for this assertion.
	const parsed: unknown = JSON.parse(output);

	if (Value.Check(TerminalArraySchema, parsed)) {return parsed;}

	if (!Value.Check(TerminalResponseSchema, parsed)) {return [];}

	if (Value.Check(TerminalArraySchema, parsed.terminals)) {return parsed.terminals;}

	if (Value.Check(TerminalResponseSchema, parsed.result)
		&& Value.Check(TerminalArraySchema, parsed.result.terminals)) {return parsed.result.terminals;}

	return [];
}

/** Send one newline-delimited renderer IPC command and await its acknowledgement. */
function request(path: string, type: RendererRequest["type"], text?: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		let settled = false;
		let response = "";
		const timer = setTimeout(() => finish(new Error("Renderer IPC timeout")), 2000);

		const finish = (error?: Error) => {
			if (settled) {return;}

			settled = true;
			clearTimeout(timer);
			socket.destroy();

			if (error) {reject(error);} else {resolve();}
		};

		socket.setEncoding("utf8");
		socket.once("connect", () => {
			const message: RendererRequest = { id: randomUUID(), type };

			if (text !== undefined) {message.text = text;}

			socket.write(`${JSON.stringify(message)}\n`);
		});
		socket.on("data", (chunk: string) => {
			response += chunk;
			const newline = response.indexOf("\n");

			if (newline < 0) {return;}

			try {
				const value: unknown = JSON.parse(response.slice(0, newline));

				if (!Value.Check(RendererResponseSchema, value) || value.ok !== true) {
					const message = Value.Check(RendererResponseSchema, value) && Value.Check(StringSchema, value.error)
						? value.error
						: "Renderer rejected update";

					throw new Error(message);
				}

				finish();
			} catch (error) { finish(error instanceof Error ? error : new Error("Invalid renderer response")); }
		});
		socket.once("error", finish);
		socket.once("end", () => finish(new Error("Renderer closed IPC connection")));
	});
}

function terminalAddress(terminal: Terminal): string | undefined { return terminal.id ?? terminal.address ?? terminal.terminal_id ?? terminal.name; }

function readIdleSince(terminal: Terminal): number | undefined {
	const value = terminal.labels?.[IDLE_SINCE_LABEL];

	if (value === undefined || !/^\d+$/.test(value)) {return undefined;}

	const parsed = Number(value);

	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Owns only HC renderer children carrying its owner label. HC or IPC failures never affect agent work. */
export class HcActivityObserver {
	readonly #parent: string;
	readonly #runHc: HcCommandRunner;
	readonly #owner: string;
	readonly #renderers = new Map<string, Renderer>();
	readonly #activityState = new ActivityEventState();
	readonly #activeAgents = new Map<string, AgentActivity>();
	#unsubscribe?: () => void;
	#tail: Promise<void> = Promise.resolve();
	#healthTimer?: ReturnType<typeof setInterval>;
	#healthInFlight = false;
	#closed = false;

	private constructor(parent: string, runHc: HcCommandRunner) {
		this.#parent = parent;
		this.#runHc = runHc;
		this.#owner = hash(parent);
	}

	/** Attach only in an HC parent terminal, then replay the feed snapshot. */
	static async attach(feed: ActivityFeed, environment: NodeJS.ProcessEnv = process.env, runHc: HcCommandRunner = defaultHcCommand): Promise<HcActivityObserver | undefined> {
		const parent = environment.HC_TERMINAL_ID;

		if (!parent) {return undefined;}

		const observer = new HcActivityObserver(parent, runHc);

		try {
			await observer.#listOwned();
			const subscription = feed.subscribe((event) => observer.#enqueue(event));
			observer.#unsubscribe = () => subscription.unsubscribe();
			await observer.#enqueue(subscription.snapshot);
			observer.#healthTimer = setInterval(() => { void observer.#checkHealth(); }, HEALTH_INTERVAL_MS);
			observer.#healthTimer.unref();

			return observer;
		} catch {
			await observer.close();

			return undefined;
		}
	}

	/** Enrich compact HC `ls` rows with full terminal names and labels. */
	async #listTerminals(args: Array<string>, requireEnrichment = false): Promise<Array<Terminal>> {
		const listed = parseTerminals(await this.#runHc(args));

		return Promise.all(listed.map(async (terminal) => {
			const address = terminal.address ?? terminal.id ?? terminal.terminal_id;

			if (address === undefined) {return terminal;}

			try {
				const parsedTerminal: unknown = JSON.parse(await this.#runHc(["get", address, "--json"]));

				if (!Value.Check(TerminalSchema, parsedTerminal)) {throw new Error("HC returned an invalid terminal record.");}

				return parsedTerminal;
			}

			catch (error) {
				if (requireEnrichment) {throw error;}

				return terminal;
			}
		}));
	}
	async #listOwned(): Promise<Array<Terminal>> {
		return this.#listTerminals(["ls", "--json", "--label", `${OWNER_LABEL}=${this.#owner}`]);
	}

	#enqueue(event: ActivityEvent): Promise<void> {
		const next = this.#tail.then(() => this.#handle(event));
		this.#tail = next.catch(() => undefined);

		return this.#tail;
	}
	#enqueueHealth(): Promise<void> {
		const next = this.#tail.then(() => this.#healthCheck());
		this.#tail = next.catch(() => undefined);

		return this.#tail;
	}

	/** Apply ordered feed changes; idle renderers are retained but are not display-eligible. */
	async #handle(event: ActivityEvent): Promise<void> {
		if (this.#closed || !this.#activityState.apply(event)) {return;}

		if (event.type === "snapshot") {
			const snapshotAt = Date.now();
			const current = new Map(event.agents.map((agent) => [agent.name, agent]));
			this.#activeAgents.clear();

			for (const agent of event.agents) {if (agent.active) {this.#activeAgents.set(agent.name, structuredClone(agent));}}

			for (const name of this.#renderers.keys()) {if (!current.has(name)) {await this.#closeRenderer(name);}}

			for (const agent of event.agents) {if (agent.active) {await this.#show(agent);}}

			await this.#reconcileIdle(event.agents, snapshotAt);

			return;
		}

		if (event.type === "removed") {
			this.#activeAgents.delete(event.name);
			await this.#closeRenderer(event.name);

			return;
		}

		if (event.type === "state" && !event.active) {
			this.#activeAgents.delete(event.name);
			const renderer = this.#renderers.get(event.name);

			if (renderer !== undefined && renderer.conversationId === event.conversationId) {
				renderer.agent = { ...renderer.agent, active: false, sequence: event.sequence, lines: [...event.lines] };
				renderer.idleSince = Date.now();
				renderer.failedPings = 0;

				try { await this.#persistIdleSince(renderer, renderer.idleSince); } catch { /* Persistence failure must not skip idle retention enforcement. */ }

				await this.#enforceIdleLimit();
			}

			return;
		}

		if (event.type === "state" && event.active) {
			const agent = { name: event.name, conversationId: event.conversationId, active: true, sequence: event.sequence, lines: [...event.lines] };
			this.#activeAgents.set(event.name, agent);
			await this.#show(agent);

			return;
		}

		if (event.type === "activity") {
			const renderer = this.#renderers.get(event.name);
			const activeAgent = this.#activeAgents.get(event.name);

			if (activeAgent !== undefined && activeAgent.conversationId === event.conversationId && (renderer === undefined || renderer.conversationId !== event.conversationId || activeAgent !== renderer.agent)) {activeAgent.lines.push(event.line);}

			if (renderer !== undefined && renderer.conversationId === event.conversationId) {
				renderer.agent.lines.push(event.line);

				if (renderer.agent.active) {await request(renderer.path, "append", `\n\n${event.line}`);}
			}
		}
	}

	/** Reuse/create a renderer for an active agent, then reset and replay its current work projection. */
	async #show(agent: AgentActivity): Promise<void> {
		let renderer = this.#renderers.get(agent.name);
		const name = terminalName(this.#parent, agent.name);
		const path = socketPath(this.#parent, agent.name);

		if (renderer === undefined || renderer.conversationId !== agent.conversationId) {
			if (renderer !== undefined) {await this.#closeRenderer(agent.name);}

			const owned = await this.#listOwned();
			const ownedForAgent = (terminal: Terminal) => terminal.labels?.[OWNER_LABEL] === this.#owner && terminal.labels?.[AGENT_LABEL] === agentHash(agent.name);
			const existing = owned.find((terminal) => terminal.name === name && ownedForAgent(terminal));
			const legacy = owned.find((terminal) => terminal.name === legacyTerminalName(this.#parent, agent.name) && ownedForAgent(terminal));
			const reusable = existing ?? legacy;

			if (reusable === undefined) {
				await this.#runHc(["run", "--bg", "--name", name, "--cwd", process.cwd(), "--label", `${OWNER_LABEL}=${this.#owner}`, "--label", `${AGENT_LABEL}=${agentHash(agent.name)}`, "node", rendererPath, path, rendererTypeboxUrl, rendererTypeboxValueUrl]);
			} else if (reusable.labels?.[IDLE_SINCE_LABEL] !== undefined) {
				await this.#setTerminalLabel(reusable, `${IDLE_SINCE_LABEL}=`);
			}

			renderer = { name: reusable?.name ?? name, path, conversationId: agent.conversationId, agent, failedPings: 0 };
			this.#renderers.set(agent.name, renderer);
		} else {
			const retainedRenderer = renderer;
			const wasIdle = !retainedRenderer.agent.active;
			retainedRenderer.agent = agent;
			retainedRenderer.failedPings = 0;

			if (wasIdle || retainedRenderer.idleSince !== undefined) {
				const existing = (await this.#listOwned()).find((terminal) => terminal.name === retainedRenderer.name && terminal.labels?.[OWNER_LABEL] === this.#owner && terminal.labels?.[AGENT_LABEL] === agentHash(agent.name));

				if (existing === undefined) {
					this.#renderers.delete(agent.name);

					return this.#show(agent);
				}

				retainedRenderer.idleSince = undefined;

				if (existing.labels?.[IDLE_SINCE_LABEL] !== undefined) {await this.#setTerminalLabel(existing, `${IDLE_SINCE_LABEL}=`);}
			}
		}

		const activeRenderer = renderer;

		try {
			await request(activeRenderer.path, "ping");
		} catch {
			const until = Date.now() + 5000;
			let ready = false;

			while (Date.now() < until) {
				try { await request(activeRenderer.path, "ping"); ready = true; break; }
				catch { await new Promise((resolve) => { setTimeout(resolve, 50); }); }
			}

			if (!ready) {throw new Error(`HC renderer ${name} did not become ready.`);}
		}

		activeRenderer.agent = agent;
		activeRenderer.agent.active = true;
		activeRenderer.failedPings = 0;
		await request(activeRenderer.path, "reset");

		if (agent.lines.length) {await request(activeRenderer.path, "append", agent.lines.join("\n\n"));}
	}

	/** Restore only existing renderers for feed members; missing idle renderers are never created. */
	async #reconcileIdle(agents: Array<AgentActivity>, snapshotAt: number): Promise<void> {
		const byHash = new Map(agents.map((agent) => [agentHash(agent.name), agent]));
		const owned = await this.#listOwned();
		const candidates: Array<{ agent: AgentActivity; terminal: Terminal; since: number }> = [];

		for (const terminal of owned) {
			if (terminal.labels?.[OWNER_LABEL] !== this.#owner) {continue;}

			const agent = byHash.get(terminal.labels[AGENT_LABEL] ?? "");

			if (agent === undefined) {
				if (terminal.name !== undefined) {await this.#killOwned(terminal);}

				continue;
			}

			if (agent.active || (terminal.name !== terminalName(this.#parent, agent.name) && terminal.name !== legacyTerminalName(this.#parent, agent.name))) {continue;}

			let since = readIdleSince(terminal);

			if (since === undefined) {
				since = snapshotAt;

				try { await this.#setTerminalLabel(terminal, `${IDLE_SINCE_LABEL}=${since}`); } catch { /* Startup time remains a safe in-memory fallback. */ }
			}

			const renderer: Renderer = { name: terminal.name, path: socketPath(this.#parent, agent.name), conversationId: agent.conversationId, agent, idleSince: since, failedPings: 0 };
			this.#renderers.set(agent.name, renderer);
			candidates.push({ agent, terminal, since });
		}

		for (const [name, renderer] of this.#renderers) {
			if (!renderer.agent.active && !candidates.some((candidate) => candidate.agent.name === name)) {this.#renderers.delete(name);}
		}

		candidates.sort((left, right) => left.since - right.since || left.agent.name.localeCompare(right.agent.name));

		while (candidates.length > IDLE_RETENTION_LIMIT) {
			const oldest = candidates.shift();

			if (oldest !== undefined) {await this.#closeRenderer(oldest.agent.name);}
		}
	}

	async #enforceIdleLimit(): Promise<void> {
		const idle = [...this.#renderers.entries()]
			.filter((entry): entry is [string, Renderer & { idleSince: number }] => !entry[1].agent.active && entry[1].idleSince !== undefined)
			.sort((left, right) => left[1].idleSince - right[1].idleSince || left[0].localeCompare(right[0]));

		while (idle.length > IDLE_RETENTION_LIMIT) {
			const oldest = idle.shift();

			if (oldest !== undefined) {await this.#closeRenderer(oldest[0]);}
		}
	}

	async #persistIdleSince(renderer: Renderer, since: number): Promise<void> {
		const terminal = (await this.#listOwned()).find((item) => item.name === renderer.name && item.labels?.[OWNER_LABEL] === this.#owner);

		if (terminal === undefined) {
			if (this.#renderers.get(renderer.agent.name) === renderer) {this.#renderers.delete(renderer.agent.name);}

			return;
		}

		await this.#setTerminalLabel(terminal, `${IDLE_SINCE_LABEL}=${since}`);
	}
	async #setTerminalLabel(terminal: Terminal, label: string): Promise<void> {
		const address = terminalAddress(terminal);

		if (address === undefined || terminal.labels?.[OWNER_LABEL] !== this.#owner) {return;}

		await this.#runHc(["label", address, label]);
	}

	/** Ping active renderers each second; idle failures only discard cache, never restart an idle display. */
	async #checkHealth(): Promise<void> {
		if (this.#closed || this.#healthInFlight) {return;}

		this.#healthInFlight = true;

		try { await this.#enqueueHealth(); }
		finally { this.#healthInFlight = false; }
	}
	async #healthCheck(): Promise<void> {
		for (const [agentName, agent] of this.#activeAgents) {
			if (this.#closed) {return;}

			const renderer = this.#renderers.get(agentName);

			if (renderer === undefined) {
				try { await this.#show(agent); } catch { /* Retry on the next health tick; agent work is independent. */ }

				continue;
			}

			try {
				await request(renderer.path, "ping");
				renderer.failedPings = 0;
			} catch {
				renderer.failedPings++;

				if (renderer.failedPings >= HEALTH_FAILURE_LIMIT) {
					try { await this.#recoverActive(agentName, renderer); } catch { /* Retry after the next health tick. */ }
				}
			}
		}

		for (const [agentName, renderer] of this.#renderers) {
			if (this.#closed || renderer.agent.active || this.#renderers.get(agentName) !== renderer) {continue;}

			try { await request(renderer.path, "ping"); }
			catch { if (this.#renderers.get(agentName) === renderer) {this.#renderers.delete(agentName);} }
		}
	}

	/** After two failed pings, inventory-confirm ownership before killing/recreating the active renderer. */
	async #recoverActive(agentName: string, renderer: Renderer): Promise<void> {
		const inventory = await this.#listTerminals(["ls", "--json"], true);
		const sameName = inventory.find((terminal) => terminal.name === renderer.name);

		if (sameName !== undefined && (sameName.labels?.[OWNER_LABEL] !== this.#owner || sameName.labels?.[AGENT_LABEL] !== agentHash(agentName))) {return;}

		if (sameName !== undefined) {await this.#killOwned(sameName);}

		if (this.#renderers.get(agentName) !== renderer) {return;}

		this.#renderers.delete(agentName);
		await this.#show(renderer.agent);
	}

	/** Close only an exact owned renderer; retain cache if HC cannot confirm cleanup. */
	async #closeRenderer(agentName: string): Promise<void> {
		const renderer = this.#renderers.get(agentName);

		if (renderer === undefined) {return;}

		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const terminal = (await this.#listOwned()).find((item) => item.name === renderer.name && item.labels?.[OWNER_LABEL] === this.#owner);

				if (terminal !== undefined) {await this.#killOwned(terminal);}

				if (this.#renderers.get(agentName) === renderer) {this.#renderers.delete(agentName);}

				return;
			} catch {
				if (attempt < 2) {await new Promise((resolve) => { setTimeout(resolve, 100 * (attempt + 1)); });}
			}
		}
	}
	async #killOwned(terminal: Terminal): Promise<void> {
		if (terminal.labels?.[OWNER_LABEL] !== this.#owner) {return;}

		const id = terminalAddress(terminal);

		if (id === undefined) {return;}

		await this.#runHc(["kill", id]);

		try { await this.#runHc(["rm", id]); } catch { /* Finished terminals may already be removed. */ }
	}

	/** Detach and drain; active child terminals intentionally remain children of the HC parent. */
	async close(): Promise<void> {
		if (this.#closed) {return;}

		this.#closed = true;

		if (this.#healthTimer !== undefined) {clearInterval(this.#healthTimer);}

		this.#unsubscribe?.();
		await this.#tail;
	}
}
