import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";

export interface ToolSelection {
	tools: Array<ToolRegistration>;
	extensions: Array<Extension>;
}

/** Immutable snapshot of executable tool registrations available to managed agents. */
export class ToolRegistry {
	readonly #registrations: ReadonlyMap<string, ToolRegistration>;
	readonly #owners: ReadonlyMap<string, Extension>;
	readonly #toolNames: ReadonlyArray<string>;

	constructor(extensions: ReadonlyArray<Extension>) {
		const registrations = new Map<string, ToolRegistration>();
		const owners = new Map<string, Extension>();
		const names: Array<string> = [];

		for (const extension of extensions) {
			for (const tool of extension.tools ?? []) {
				const existingOwner = owners.get(tool.name);

				if (existingOwner !== undefined) {
					throw new Error(`Duplicate durable tool "${tool.name}" registered by extensions "${existingOwner.name}" and "${extension.name}".`);
				}

				registrations.set(tool.name, tool);
				owners.set(tool.name, extension);
				names.push(tool.name);
			}
		}

		this.#registrations = registrations;
		this.#owners = owners;
		this.#toolNames = Object.freeze(names);
		Object.freeze(this);
	}

	/** Registered selectable names, in extension and registration order. */
	get toolNames(): ReadonlyArray<string> {
		return this.#toolNames;
	}

	/** Resolve an exact requested allowlist, preserving tool order and first-use owner order. */
	resolve(names: ReadonlyArray<string>): ToolSelection {
		const tools: Array<ToolRegistration> = [];
		const extensions: Array<Extension> = [];
		const selectedOwners = new Set<Extension>();

		for (const name of names) {
			const tool = this.#registrations.get(name);
			const owner = this.#owners.get(name);

			if (tool === undefined || owner === undefined) {
				throw new Error(`Durable tool "${name}" is unavailable in this runtime.`);
			}

			tools.push(tool);

			if (!selectedOwners.has(owner)) {
				selectedOwners.add(owner);
				extensions.push(owner);
			}
		}

		return { tools, extensions };
	}
}
