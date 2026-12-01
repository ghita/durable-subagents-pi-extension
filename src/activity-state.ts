import type { ConversationId } from "@earendil-works/pi-durable";
import type { ActivityEvent, AgentActivity } from "./activity-feed.ts";

/** Shared ordered activity projection used by every managed-agent observer. */
export class ActivityState {
	readonly #agents = new Map<string, AgentActivity>();
	readonly #retired = new Map<string, Set<ConversationId>>();
	#sequence = -1;

	get sequence(): number { return this.#sequence; }
	get(name: string): AgentActivity | undefined {
		const agent = this.#agents.get(name);
		return agent === undefined ? undefined : structuredClone(agent);
	}
	values(): AgentActivity[] { return [...this.#agents.values()].map((agent) => structuredClone(agent)); }

	/** Apply only fresh, identity-consistent events; snapshots are authoritative replacements. */
	apply(event: ActivityEvent): boolean {
		if (!Number.isSafeInteger(event.sequence) || event.sequence <= this.#sequence) return false;
		if (event.type === "snapshot") {
			const previous = new Map(this.#agents);
			this.#agents.clear();
			for (const agent of event.agents) {
				if (agent.sequence > event.sequence) continue;
				this.#agents.set(agent.name, structuredClone({ ...agent, sequence: event.sequence }));
			}
			for (const [name, oldAgent] of previous) {
				if (this.#agents.get(name)?.conversationId === oldAgent.conversationId) continue;
				const identities = this.#retired.get(name) ?? new Set<ConversationId>();
				identities.add(oldAgent.conversationId);
				this.#retired.set(name, identities);
			}
			this.#sequence = event.sequence;
			return true;
		}
		this.#sequence = event.sequence;
		const current = this.#agents.get(event.name);
		const retired = this.#retired.get(event.name);
		if (retired?.has(event.conversationId)) return false;
		if (event.type === "removed") {
			if (current === undefined || current.conversationId !== event.conversationId) return false;
			this.#agents.delete(event.name);
			const identities = retired ?? new Set<ConversationId>();
			identities.add(current.conversationId);
			this.#retired.set(event.name, identities);
		} else if (event.type === "activity") {
			if (current === undefined || current.conversationId !== event.conversationId) return false;
			current.lines.push(event.line);
			current.sequence = event.sequence;
		} else {
			if (current !== undefined && current.conversationId !== event.conversationId) {
				if (event.type !== "state") return false;
				const identities = retired ?? new Set<ConversationId>();
				identities.add(current.conversationId);
				this.#retired.set(event.name, identities);
			}
			this.#agents.set(event.name, {
				name: event.name,
				conversationId: event.conversationId,
				active: event.active,
				sequence: event.sequence,
				lines: [...event.lines],
			});
		}
		return true;
	}
}
