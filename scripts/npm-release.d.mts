export interface NpmLookupResult {
	published: boolean;
	packageSpec: string;
	lookup?: unknown;
	resolvedVersion?: string;
}

export interface SpawnResultLike {
	status: number | null;
	stdout?: string | null;
	stderr?: string | null;
	error?: Error;
}

export interface SpawnOptions {
	encoding?: "utf8";
	stdio?: "inherit";
}

export interface ExactLookupOptions {
	name: string;
	version: string;
	spawn?: (command: string, args: Array<string>, options: SpawnOptions) => SpawnResultLike;
	npm?: string;
}

export function npmExecutable(): string;
export function isNpmNotFound(lookup: SpawnResultLike): boolean;
export function isTransientNpmLookupError(error: Error | string | { message?: string }): boolean;
export function lookupExactNpmVersion(options: ExactLookupOptions): NpmLookupResult;
export function waitForExactNpmVersion(options: {
	name: string;
	version: string;
	timeoutMs?: number;
	intervalMs?: number;
	lookup?: (options: { name: string; version: string }) => NpmLookupResult | Promise<NpmLookupResult>;
	now?: () => number;
	sleep?: (milliseconds: number) => Promise<void>;
}): Promise<NpmLookupResult>;
