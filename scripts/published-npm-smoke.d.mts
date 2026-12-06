export interface NamedCommand {
	name?: string;
	source?: string;
}

export interface RpcRecord {
	type?: string;
	method?: string;
	message?: string;
}

export function hasAgentsCommand(commands: Array<NamedCommand>): boolean;
export function hasAgentsHelpNotify(records: Array<RpcRecord>): boolean;
export function getCredentialFreeEnvironment(base?: NodeJS.ProcessEnv, offline?: boolean): NodeJS.ProcessEnv;
