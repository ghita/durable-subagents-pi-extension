import { UserEntry, AssistantEntry, ToolResultEntry } from '@earendil-works/pi-durable';
import type { ConversationId, ConversationView, EntryId, Cursor, Conversation, ConversationWatch, WatchEnd } from '@earendil-works/pi-durable';
import type { ToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";


export interface AgentActivity {
	name: string;
	conversationId: ConversationId;
	active: boolean;
	sequence: number;
	lines: Array<string>;
	/** Work period represented by `lines`; absent on legacy/synthetic events. */
	workKey?: string;
	/** Durable inclusive entry boundary for the projected work period. */
	workStart?: EntryId;
	/** False until the current period's replay boundary is known. */
	projectionReady?: boolean;
}

export type ActivityEvent =
	| { type: "snapshot"; sequence: number; agents: Array<AgentActivity> }
	| { type: "activity"; sequence: number; name: string; conversationId: ConversationId; line: string }
	| { type: "state"; sequence: number; name: string; conversationId: ConversationId; active: boolean; lines: Array<string>; workKey?: string; workStart?: EntryId; projectionReady?: boolean }
	| { type: "removed"; sequence: number; name: string; conversationId: ConversationId };

export type ActivityObserver = (event: ActivityEvent) => void | Promise<void>;

export interface ActivitySubscription {
	snapshot: ActivityEvent;
	unsubscribe(): void;
}

export type ActivityFeedWatch = Pick<ConversationWatch, "value" | "start"> & { stop(): void | Promise<WatchEnd | undefined>; readonly closed?: ConversationWatch["closed"] };

export type ActivityFeedConversation = {
	watch(context: Context): Promise<ActivityFeedWatch>;
	entries: Conversation["entries"];
};

export interface ActivityFeedHarness {
	conversation(id: ConversationId, context: Context): Promise<ActivityFeedConversation | undefined>;
}

export interface ActivityFeedService {
	activityAgents(): Promise<Array<{ name: string; conversationId: ConversationId; active: boolean; workKey?: string; workStart?: EntryId }>>;
}

export interface ActivityState extends AgentActivity {
	/** Sequence of the snapshot/state event that most recently replaced `lines`. */
	resetSequence: number;
}

/** Shared event transition logic used by each independent activity observer. */
export class ActivityEventState {
	readonly #agents = new Map<string, ActivityState>();
	readonly #conversationIds = new Map<string, ConversationId>();
	readonly #removedConversationIds = new Map<string, ConversationId>();
	#sequence = -1;

	get(name: string, conversationId?: ConversationId): ActivityState | undefined {
		const agent = this.#agents.get(name);

		return agent !== undefined && (conversationId === undefined || agent.conversationId === conversationId)
			? structuredClone(agent)
			: undefined;
	}

	values(): Array<ActivityState> { return [...this.#agents.values()].map((agent) => structuredClone(agent)); }

	apply(event: ActivityEvent): boolean {
		if (event.sequence <= this.#sequence) {return false;}

		this.#sequence = event.sequence;

		if (event.type === "snapshot") {
			this.#agents.clear();
			this.#conversationIds.clear();
			this.#removedConversationIds.clear();

			for (const agent of event.agents) {
				this.#conversationIds.set(agent.name, agent.conversationId);
				this.#agents.set(agent.name, { ...structuredClone(agent), projectionReady: agent.projectionReady ?? true, resetSequence: event.sequence });
			}

			return true;
		}

		const knownId = this.#conversationIds.get(event.name);

		if (event.type === "removed") {
			if (knownId !== undefined && knownId !== event.conversationId) {return false;}

			this.#agents.delete(event.name);
			this.#conversationIds.set(event.name, event.conversationId);
			this.#removedConversationIds.set(event.name, event.conversationId);

			return true;
		}

		if (event.type === "activity") {
			if (knownId !== undefined && knownId !== event.conversationId) {return false;}

			if (this.#removedConversationIds.get(event.name) === event.conversationId) {return false;}

			const current = this.#agents.get(event.name);
			const next = current ?? { name: event.name, conversationId: event.conversationId, active: true, sequence: event.sequence, lines: [], projectionReady: true, resetSequence: event.sequence };
			next.sequence = event.sequence;
			next.lines.push(event.line);
			this.#conversationIds.set(event.name, event.conversationId);
			this.#agents.set(event.name, next);

			return true;
		}

		if (this.#removedConversationIds.get(event.name) === event.conversationId) {return false;}

		if (knownId !== undefined && knownId !== event.conversationId
			&& this.#removedConversationIds.get(event.name) !== knownId) {return false;}

		this.#removedConversationIds.delete(event.name);
		this.#conversationIds.set(event.name, event.conversationId);
		this.#agents.set(event.name, {
			name: event.name, conversationId: event.conversationId, active: event.active,
			sequence: event.sequence, lines: [...event.lines], workKey: event.workKey, workStart: event.workStart,
			projectionReady: event.projectionReady ?? true, resetSequence: event.sequence,
		});

		return true;
	}
}

function safeText(value: string): string {
	const normalized = value.replaceAll(/\r\n?/g, "\n");

	return Array.from(normalized).filter((character) => {
		const codePoint = character.codePointAt(0) ?? 0;

		return !(codePoint <= 0x08 || codePoint === 0x0b || codePoint === 0x0c
			|| (codePoint >= 0x0e && codePoint <= 0x1f)
			|| (codePoint >= 0x7f && codePoint <= 0x9f));
	}).join("");
}

function projectEntries(entries: ConversationView["entries"], calls = new Map<string, ToolCall>()): Array<string> {
	for (const entry of entries) {
		if (!AssistantEntry.is(entry)) {continue;}

		const message = entry.model?.[0];

		if (message?.role !== "assistant") {continue;}

		for (const part of message.content) {if (part.type === "toolCall") {calls.set(part.id, part);}}
	}

	const lines: Array<string> = [];

	for (const entry of entries) {
		if (UserEntry.is(entry)) {
			const message = entry.model?.[0];

			if (message?.role !== "user") {continue;}

			const text = Array.isArray(message.content)
				? message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("")
				: message.content;

			if (text.trim()) {lines.push(`[user input]\n${safeText(text)}`);}
		} else if (AssistantEntry.is(entry)) {
			const message = entry.model?.[0];
			const text = message?.role === "assistant" ? safeText(message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("")) : "";

			if (text.trim()) {lines.push(`[assistant]\n${text}`);}
		} else if (ToolResultEntry.is(entry)) {
			const result = entry.model?.[0];

			if (result?.role !== "toolResult") {continue;}

			const call = calls.get(result.toolCallId);
			let args = "{}";

			try { args = JSON.stringify(call?.arguments ?? {}) ?? "{}"; } catch { /* use empty args */ }

			args = safeText(args).replaceAll(/\s+/g, " ");

			if (args.length > 500) {args = `${args.slice(0, 499)}…`;}

			const toolName = safeText(call?.name ?? result.toolName).replaceAll(/\s+/g, " ");
			lines.push(`[tool] ${toolName} ${args} — ${result.isError ? "failed" : "finished"}`);
			calls.delete(result.toolCallId);
		}
	}

	return lines;
}

type TrackedAgent = { name: string; id: ConversationId; conversation: ActivityFeedConversation; watch: ActivityFeedWatch; view: ConversationView; active: boolean; hydrated: boolean; awaitingWorkStart: boolean; lastEntry?: EntryId; workKey?: string; workStart?: EntryId; projectionReady: boolean; lines: Array<string>; toolCalls: Map<string, ToolCall> };

type Subscriber = { callback: ActivityObserver; tail: Promise<void>; closed: boolean; queued: number };

/** Ordered, replayable-in-the-small activity stream. Each observer begins with a complete snapshot. */
export class ManagedAgentActivityFeed {
	readonly #harness: ActivityFeedHarness;
	readonly #service: ActivityFeedService;
	readonly #agents = new Map<string, TrackedAgent>();
	readonly #subscribers = new Set<Subscriber>();
	#sequence = 0;
	#tail: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(harness: ActivityFeedHarness, service: ActivityFeedService) { this.#harness = harness; this.#service = service; }

	async start(): Promise<void> { await this.refresh(); }

	subscribe(callback: ActivityObserver): ActivitySubscription {
		if (this.#closed) {throw new Error("Activity feed is closed.");}

		const subscriber: Subscriber = { callback, tail: Promise.resolve(), closed: false, queued: 0 };
		this.#subscribers.add(subscriber);

		const snapshot: ActivityEvent = { type: "snapshot", sequence: this.#sequence,
			agents: [...this.#agents.values()].map((agent) => ({ name: agent.name, conversationId: agent.id, active: agent.active, sequence: this.#sequence, lines: [...agent.lines], workKey: agent.workKey, workStart: agent.workStart, projectionReady: agent.projectionReady })) };

		return { snapshot, unsubscribe: () => { subscriber.closed = true; this.#subscribers.delete(subscriber); } };
	}

	refresh(): Promise<void> {
		const next = this.#tail.then(() => this.#refresh());
		this.#tail = next.catch(() => { try { process.stderr.write("[durable-subagents] activity feed refresh failed.\n"); } catch { /* optional diagnostics */ } });

		return this.#tail;
	}

	currentView(name: string, conversationId?: ConversationId): ConversationView | undefined {
		const agent = this.#agents.get(name);

		return agent !== undefined && (conversationId === undefined || agent.id === conversationId) ? agent.view : undefined;
	}

	#emit(event: { type: "activity"; name: string; conversationId: ConversationId; line: string }
		| { type: "state"; name: string; conversationId: ConversationId; active: boolean; lines: Array<string>; workKey?: string; workStart?: EntryId; projectionReady?: boolean }
		| { type: "removed"; name: string; conversationId: ConversationId }): void {
		const ordered: ActivityEvent = { ...event, sequence: ++this.#sequence };

		for (const subscriber of this.#subscribers) {
			// Run synchronous observers inline so large, fast event bursts do not fill
			// a microtask queue before the observer can apply them. Async consumers keep
			// their own bounded, ordered queue and are detached if they fall behind.
			if (subscriber.queued === 0) {
				try {
					const result = subscriber.callback(structuredClone(ordered));

					if (result === undefined) {continue;}

					subscriber.queued++;
					subscriber.tail = Promise.resolve(result).catch(() => {
						// A failed observer is detached; its failure must never affect agent work.
						subscriber.closed = true;
						this.#subscribers.delete(subscriber);
					}).finally(() => { subscriber.queued--; });
					continue;
				} catch {
					subscriber.closed = true;
					this.#subscribers.delete(subscriber);
					continue;
				}
			}

			// Bound each independent queue. A permanently slow consumer is detached rather
			// than blocking work, peers, or consuming unbounded memory.
			if (subscriber.queued >= 256) {
				subscriber.closed = true;
				this.#subscribers.delete(subscriber);
				continue;
			}

			subscriber.queued++;
			subscriber.tail = subscriber.tail.then(async () => {
				if (!subscriber.closed) {await subscriber.callback(structuredClone(ordered));}
			}).catch(() => {
				subscriber.closed = true;
				this.#subscribers.delete(subscriber);
			}).finally(() => { subscriber.queued--; });
		}
	}

	async #attach(name: string, id: ConversationId): Promise<TrackedAgent> {
		const conversation = await this.#harness.conversation(id, BACKGROUND_CONTEXT);

		if (conversation === undefined) {throw new Error(`Managed agent "${name}" has no conversation.`);}

		const watch = await conversation.watch(BACKGROUND_CONTEXT);
		const agent: TrackedAgent = { name, id, conversation, watch, view: watch.value, active: false, hydrated: false, awaitingWorkStart: false, projectionReady: true, lines: [], toolCalls: new Map() };
		this.#agents.set(name, agent);
		watch.start(async (call) => {
			if (call.kind !== "value" || this.#closed) {return;}

			const next = this.#tail.then(async () => this.#update(agent, call.value));
			this.#tail = next.catch(() => undefined);
			await this.#tail;
		});

		return agent;
	}

	async #readEntries(agent: TrackedAgent, start?: EntryId): Promise<ConversationView["entries"]> {
		const entries: Array<ConversationView["entries"][number]> = [];
		let cursor: Cursor | undefined;

		do {
			const entryOptions = start === undefined
				? { order: "ascending" as const }
				: { order: "ascending" as const, minEntryId: start };

			const page = await agent.conversation.entries(entryOptions, 256, cursor, BACKGROUND_CONTEXT);
			entries.push(...page.items);
			cursor = page.next;
		} while (cursor !== undefined);

		return entries;
	}

	async #update(agent: TrackedAgent, view: ConversationView): Promise<void> {
		agent.view = view;
		const lastEntry = agent.lastEntry;
		let fresh = view.entries.filter((entry) => lastEntry === undefined || entry.id > lastEntry);

		if (lastEntry !== undefined && view.before !== undefined && view.before > lastEntry) {
			fresh = (await this.#readEntries(agent, lastEntry)).filter((entry) => entry.id > lastEntry);
		}

		if (!agent.awaitingWorkStart) {
			for (const line of projectEntries(fresh, agent.toolCalls)) {
				agent.lines.push(line);
				this.#emit({ type: "activity", name: agent.name, conversationId: agent.id, line });
			}
		}

		const last = fresh.at(-1)?.id ?? view.entries.at(-1)?.id ?? view.before;

		if (last !== undefined) {agent.lastEntry = last;}
	}

	async #refresh(): Promise<void> {
		if (this.#closed) {return;}

		const summaries = await this.#service.activityAgents();
		const names = new Set(summaries.map((item) => item.name));

		for (const [name, agent] of this.#agents) {
			if (names.has(name)) {continue;}

			await agent.watch.stop();
			this.#agents.delete(name);
			this.#emit({ type: "removed", name, conversationId: agent.id });
		}

		for (const summary of summaries) {
			let agent = this.#agents.get(summary.name);
			let attached = false;

			if (agent === undefined || agent.id !== summary.conversationId) {
				if (agent !== undefined) {
					await agent.watch.stop();
					this.#agents.delete(summary.name);
					this.#emit({ type: "removed", name: summary.name, conversationId: agent.id });
				}

				agent = await this.#attach(summary.name, summary.conversationId);
				attached = true;
			}

			if (!agent.hydrated) {
				const all = await this.#readEntries(agent);
				const waitingForBoundary = summary.workKey !== undefined && summary.workStart === undefined;

				if (!waitingForBoundary) {
					let relevant = all;

					if (summary.workStart !== undefined) {
						const workStart = summary.workStart;
						relevant = all.filter((entry) => entry.id >= workStart);
					}

					for (const line of projectEntries(relevant, agent.toolCalls)) {agent.lines.push(line);}
				}

				agent.lastEntry = all.at(-1)?.id;
				agent.workKey = summary.workKey;
				agent.workStart = summary.workStart;
				agent.awaitingWorkStart = waitingForBoundary;
				agent.projectionReady = !waitingForBoundary;
				agent.hydrated = true;
			}

			const newWorkPeriod = summary.workKey !== undefined && agent.workKey !== summary.workKey;
			const workBoundaryArrived = agent.awaitingWorkStart && summary.workKey === agent.workKey && summary.workStart !== undefined;
			const workBoundaryChanged = !agent.awaitingWorkStart && summary.workKey === agent.workKey && summary.workStart !== agent.workStart;

			if (newWorkPeriod) {
				agent.lines = [];
				agent.toolCalls.clear();
				agent.awaitingWorkStart = summary.workStart === undefined;
				agent.projectionReady = !agent.awaitingWorkStart;

				if (summary.workStart !== undefined) {
					const all = await this.#readEntries(agent, summary.workStart);

					for (const line of projectEntries(all, agent.toolCalls)) {agent.lines.push(line);}

					agent.lastEntry = all.at(-1)?.id ?? agent.lastEntry;
				}
			} else if (workBoundaryArrived || workBoundaryChanged) {
				agent.lines = [];
				agent.toolCalls.clear();

				if (summary.workStart === undefined) {
					agent.awaitingWorkStart = summary.workKey !== undefined;
					agent.projectionReady = !agent.awaitingWorkStart;
				} else {
					const all = await this.#readEntries(agent, summary.workStart);

					for (const line of projectEntries(all, agent.toolCalls)) {agent.lines.push(line);}

					agent.lastEntry = all.at(-1)?.id ?? agent.lastEntry;
					agent.awaitingWorkStart = false;
					agent.projectionReady = true;
				}
			}

			agent.workKey = summary.workKey;
			agent.workStart = summary.workStart;

			if (attached || agent.active !== summary.active || newWorkPeriod || workBoundaryArrived || workBoundaryChanged) {
				agent.active = summary.active;
				this.#emit({ type: "state", name: agent.name, conversationId: agent.id, active: agent.active, lines: [...agent.lines], workKey: agent.workKey, workStart: agent.workStart, projectionReady: agent.projectionReady });
			}
		}
	}

	async close(): Promise<void> {
		if (this.#closed) {return;}

		this.#closed = true;
		this.#subscribers.clear();
		await this.#tail;
		await Promise.allSettled([...this.#agents.values()].map((agent) => agent.watch.stop()));
		this.#agents.clear();
	}
}
