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
export function hasWorkflowListNotify(records: Array<RpcRecord>): boolean;
export function getCredentialFreeEnvironment(base?: NodeJS.ProcessEnv, offline?: boolean): NodeJS.ProcessEnv;

export interface RpcChildForCleanup {
	stdin: { end(): void };
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	on(event: "exit", listener: () => void): void;
	off?(event: "exit", listener: () => void): void;
	kill(signal: NodeJS.Signals): boolean;
}

export function stopRpcChild(
	child: RpcChildForCleanup,
	options?: { graceMs?: number; killGraceMs?: number },
): Promise<void>;
