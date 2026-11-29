import { createHash, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ActivityEvent, AgentActivity, ManagedAgentActivityFeed } from "./activity-feed.ts";

const execFileAsync = promisify(execFile);
const rendererPath = fileURLToPath(new URL("./herdr-pane-renderer.cjs", import.meta.url));
const OWNER_LABEL = "durable-subagents-observer";
type Terminal = { name?: string; id?: string; address?: string; terminal_id?: string; labels?: Record<string, string> };

/**
 * Produce the stable, fixed-width identifier used in HC-safe names, labels, and
 * IPC endpoints. Hashing keeps raw parent IDs and agent names out of those
 * external identifiers while allowing a reload to derive the same value.
 */
function hash(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 20); }
/**
 * Derive the local IPC endpoint shared by the Pi-side observer and one
 * renderer. The parent/agent pair isolates renderers; Windows uses a named
 * pipe and other platforms use a socket file under the OS temp directory.
 */
function socketPath(parent: string, agent: string): string {
	const suffix = hash(`${parent}\0${agent}`);
	return process.platform === "win32" ? `\\\\.\\pipe\\dsa-hc-${suffix}` : join(tmpdir(), `dsa-hc-${suffix}.sock`);
}
/**
 * Derive a deterministic HC terminal name for a parent/agent pair. HC names
 * are restricted to lowercase letters, digits, hyphens, and underscores, so
 * the hash avoids invalid characters and makes reload lookup reproducible.
 */
function terminalName(parent: string, agent: string): string { return `dsa-${hash(`${parent}\0${agent}`)}`; }

/**
 * Run one HC CLI command and return stdout. Commands are bounded to five
 * seconds and one MiB of output; spawn, timeout, and nonzero-exit errors reject
 * so callers can fail open without affecting managed-agent work.
 */
async function hc(args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("hc", args, { encoding: "utf8", timeout: 5_000, maxBuffer: 1024 * 1024, windowsHide: true });
	return stdout;
}
/**
 * Normalize the JSON shapes returned by HC terminal inventory commands.
 * Accepts either a top-level array, `{ terminals: [...] }`, or a wrapped
 * `{ result: { terminals: [...] } }`; malformed JSON throws and unknown valid
 * shapes produce an empty list.
 */
function parseTerminals(output: string): Terminal[] {
	const parsed = JSON.parse(output) as unknown;
	if (Array.isArray(parsed)) return parsed as Terminal[];
	if (parsed && typeof parsed === "object") {
		const object = parsed as { terminals?: unknown; result?: unknown };
		if (Array.isArray(object.terminals)) return object.terminals as Terminal[];
		if (object.result && typeof object.result === "object" && Array.isArray((object.result as { terminals?: unknown }).terminals)) return (object.result as { terminals: Terminal[] }).terminals;
	}
	return [];
}

/**
 * Send one newline-delimited renderer IPC command and wait for its response.
 * `ping` probes readiness, `reset` clears the display, and `append` writes the
 * supplied text. Each request includes a random ID and waits for an `ok: true`
 * response; the two-second timeout or connection/protocol/renderer errors reject.
 */
function request(path: string, type: "ping" | "reset" | "append", text?: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect(path);
		let settled = false;
		let response = "";
		const timer = setTimeout(() => finish(new Error("Renderer IPC timeout")), 2_000);
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (error) reject(error); else resolve();
		};
		socket.setEncoding("utf8");
		socket.once("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), type, ...(text === undefined ? {} : { text }) })}\n`));
		socket.on("data", (chunk: string) => {
			response += chunk;
			const newline = response.indexOf("\n");
			if (newline < 0) return;
			try {
				const value = JSON.parse(response.slice(0, newline)) as { ok?: unknown; error?: unknown };
				if (value.ok !== true) throw new Error(typeof value.error === "string" ? value.error : "Renderer rejected update");
				finish();
			} catch (error) { finish(error instanceof Error ? error : new Error("Invalid renderer response")); }
		});
		socket.once("error", finish);
		socket.once("end", () => finish(new Error("Renderer closed IPC connection")));
	});
}

/** Owns only HC renderer children carrying its owner label. HC or IPC failures are deliberately isolated. */
export class HcActivityObserver {
	readonly #feed: ManagedAgentActivityFeed;
	readonly #parent: string;
	readonly #owner: string;
	readonly #renderers = new Map<string, { name: string; path: string; conversationId: ConversationId }>();
	#unsubscribe?: () => void;
	#tail: Promise<void> = Promise.resolve();
	#closed = false;

	/** Create an observer bound to one feed and the current HC parent terminal. */
	private constructor(feed: ManagedAgentActivityFeed, parent: string) {
		this.#feed = feed;
		this.#parent = parent;
		this.#owner = hash(parent);
	}

	/**
	 * Attach only when `HC_TERMINAL_ID` identifies a managed parent. Verify that
	 * HC is reachable, subscribe to live events, and process the feed's initial
	 * snapshot so active agents get renderers immediately. HC or setup failures
	 * are optional-display failures: unsubscribe/close and return `undefined`.
	 */
	static async attach(feed: ManagedAgentActivityFeed, environment: NodeJS.ProcessEnv = process.env): Promise<HcActivityObserver | undefined> {
		const parent = environment.HC_TERMINAL_ID;
		if (!parent) return undefined;
		const observer = new HcActivityObserver(feed, parent);
		try {
			await observer.#listOwned();
			const subscription = feed.subscribe((event) => observer.#enqueue(event));
			observer.#unsubscribe = subscription.unsubscribe;
			await observer.#enqueue(subscription.snapshot);
			return observer;
		} catch {
			await observer.close();
			return undefined;
		}
	}

	/**
	 * Inventory only terminals carrying this observer's owner label. `hc ls`
	 * supplies the filtered addresses; `hc get` enriches each result with its
	 * stable name and labels for safe reuse/cleanup checks. A failed `get` leaves
	 * that compact inventory record intact; a failed list rejects the operation.
	 */
	async #listOwned(): Promise<Terminal[]> {
		const listed = parseTerminals(await hc(["ls", "--json", "--label", `${OWNER_LABEL}=${this.#owner}`]));
		// `hc ls` intentionally returns a compact shape; `get` carries stable names
		// and labels needed to prove ownership before reuse or cleanup.
		return Promise.all(listed.map(async (terminal) => {
			const address = terminal.address ?? terminal.id ?? terminal.terminal_id;
			if (address === undefined) return terminal;
			try { return JSON.parse(await hc(["get", address, "--json"])) as Terminal; }
			catch { return terminal; }
		}));
	}

	/**
	 * Serialize feed events so snapshot replay, state changes, and appends cannot
	 * interleave on a renderer socket. Swallow handler failures into the queue
	 * tail: display faults must not reject feed delivery or interrupt agent work.
	 */
	#enqueue(event: ActivityEvent): Promise<void> {
		const next = this.#tail.then(() => this.#handle(event));
		this.#tail = next.catch(() => undefined);
		return this.#tail;
	}

	/**
	 * Apply one ordered feed event. Snapshots show active agents and clean up
	 * stale owned renderers; inactive/removed agents close their renderer; active
	 * state events show or replay a renderer; activity events append only when a
	 * matching renderer is already registered. All HC/IPC failures are isolated
	 * by the serialized queue.
	 */
	async #handle(event: ActivityEvent): Promise<void> {
		if (this.#closed) return;
		if (event.type === "snapshot") {
			const active = new Set(event.agents.filter((agent) => agent.active).map((agent) => agent.name));
			for (const agent of event.agents) {
				if (agent.active) await this.#show(agent);
			}
			for (const name of [...this.#renderers.keys()]) if (!active.has(name)) await this.#closeRenderer(name);
			// Also retire terminals left by a previous extension instance for agents
			// that became idle while Pi was reloading.
			const activeHashes = new Set(event.agents.filter((agent) => agent.active).map((agent) => hash(agent.name)));
			try {
				for (const terminal of await this.#listOwned()) {
					if (terminal.labels?.[OWNER_LABEL] !== this.#owner || activeHashes.has(terminal.labels["durable-subagents-agent"] ?? "")) continue;
					await this.#killOwned(terminal);
				}
			} catch { /* Optional display cleanup does not affect agent work. */ }
			return;
		}
		if (event.type === "removed" || (event.type === "state" && !event.active)) {
			await this.#closeRenderer(event.name);
			return;
		}
		if (event.type === "state" && event.active) {
			await this.#show({ name: event.name, conversationId: event.conversationId, active: true, sequence: event.sequence, lines: event.lines });
			return;
		}
		if (event.type === "activity") {
			const renderer = this.#renderers.get(event.name);
			if (renderer !== undefined && renderer.conversationId === event.conversationId) await request(renderer.path, "append", `\n\n${event.line}`);
		}
	}

	/**
	 * Ensure an active agent has a renderer, then redraw its current projection.
	 * Reuse the in-memory renderer or find an HC child with the deterministic
	 * name and exact owner label; otherwise start a labeled child running the
	 * renderer script. Wait for its IPC ping, reset the terminal, and append the
	 * snapshot lines. A child may outlive extension reload, but not its HC parent.
	 */
	async #show(agent: AgentActivity): Promise<void> {
		let renderer = this.#renderers.get(agent.name);
		const name = terminalName(this.#parent, agent.name);
		const path = socketPath(this.#parent, agent.name);
		if (renderer === undefined || renderer.conversationId !== agent.conversationId) {
			if (renderer !== undefined) await this.#closeRenderer(agent.name);
			const owned = await this.#listOwned();
			const existing = owned.find((terminal) => terminal.name === name && terminal.labels?.[OWNER_LABEL] === this.#owner);
			if (existing === undefined) {
				await hc(["run", "--bg", "--name", name, "--cwd", process.cwd(), "--label", `${OWNER_LABEL}=${this.#owner}`, "--label", `durable-subagents-agent=${hash(agent.name)}`, "node", rendererPath, path]);
			}
			renderer = { name, path, conversationId: agent.conversationId };
			this.#renderers.set(agent.name, renderer);
		}
		const activeRenderer = renderer;
		// Reloads/reconnects are snapshot-based: clear any previous screen and replay only the public projection.
		try {
			await request(activeRenderer.path, "ping");
		} catch {
			// HC may have accepted the child but not started its renderer yet.
			const until = Date.now() + 5_000;
			let ready = false;
			while (Date.now() < until) {
				try { await request(activeRenderer.path, "ping"); ready = true; break; }
				catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
			}
			if (!ready) throw new Error(`HC renderer ${name} did not become ready.`);
		}
		await request(activeRenderer.path, "reset");
		if (agent.lines.length) await request(activeRenderer.path, "append", agent.lines.join("\n\n"));
	}

	/**
	 * Close an idle agent's renderer only after inventory confirms the exact
	 * terminal name and owner label. Retry transient HC/inventory failures up to
	 * three times; retain the local registration if cleanup remains uncertain so
	 * a later idle snapshot can retry it.
	 */
	async #closeRenderer(agentName: string): Promise<void> {
		const renderer = this.#renderers.get(agentName);
		if (renderer === undefined) return;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const owned = await this.#listOwned();
				const terminal = owned.find((item) => item.name === renderer.name && item.labels?.[OWNER_LABEL] === this.#owner);
				if (terminal !== undefined) await this.#killOwned(terminal);
				if (this.#renderers.get(agentName) === renderer) this.#renderers.delete(agentName);
				return;
			} catch {
				// Keep the renderer registered so a later idle snapshot can retry cleanup.
				if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
			}
		}
	}

	/**
	 * Kill and then remove a terminal only if its owner label matches this
	 * observer. Prefer HC's opaque address/ID and fall back to the terminal name;
	 * removal is best effort after a successful kill because finished terminals
	 * may already have been removed.
	 */
	async #killOwned(terminal: Terminal): Promise<void> {
		if (terminal.labels?.[OWNER_LABEL] !== this.#owner) return;
		const id = terminal.id ?? terminal.address ?? terminal.terminal_id ?? terminal.name;
		if (id === undefined) return;
		await hc(["kill", id]);
		try { await hc(["rm", id]); } catch { /* finished terminals may already be removed */ }
	}

	/**
	 * Detach from the feed and drain already-queued event handling. Deliberately
	 * leave active child renderers alive across extension reload; HC's parent-child
	 * lifetime ends them when the parent Pi terminal exits.
	 */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#unsubscribe?.();
		await this.#tail;
		// Parent-child lifetime is the final cleanup guarantee. We intentionally do not kill renderers on reload.
	}
}
