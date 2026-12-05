import { access } from "node:fs/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { basename, dirname, extname, resolve } from "node:path";

const NODE_ERROR_SCHEMA = Type.Object({ code: Type.String() }, { additionalProperties: true });

export const PERSISTENT_SESSION_REQUIRED = "Persistent Pi session required: durable subagents cannot run in an ephemeral session.";

export function requireSessionFile(sessionFile: string | undefined): string {
	if (sessionFile === undefined || sessionFile.trim() === "") {throw new Error(PERSISTENT_SESSION_REQUIRED);}

	return resolve(sessionFile);
}

/** Canonical sidecar path, grouped under the transcript's directory. */
export function durableDatabasePath(sessionFile: string | undefined): string {
	const transcript = requireSessionFile(sessionFile);
	const name = basename(transcript, extname(transcript));

	return resolve(dirname(transcript), "durable-subagents-extension", `${name}.durable.sqlite`);
}

/** Previous adjacent path, retained for sessions created before sidecars were grouped. */
export function legacyDurableDatabasePath(sessionFile: string | undefined): string {
	const transcript = requireSessionFile(sessionFile);
	const name = basename(transcript, extname(transcript));

	return resolve(dirname(transcript), `${name}.durable.sqlite`);
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);

		return true;
	} catch (error) {
		if (Value.Check(NODE_ERROR_SCHEMA, error) && error.code === "ENOENT") {return false;}

		throw error;
	}
}

/** Prefer the grouped path, but keep using an existing legacy database in place. */
export async function resolveDurableDatabasePath(sessionFile: string | undefined): Promise<string> {
	const groupedPath = durableDatabasePath(sessionFile);

	if (await pathExists(groupedPath)) {return groupedPath;}

	const legacyPath = legacyDurableDatabasePath(sessionFile);

	if (await pathExists(legacyPath)) {return legacyPath;}

	return groupedPath;
}

/** Check either supported location without creating a database or its directory. */
export async function durableDatabaseExists(sessionFile: string | undefined): Promise<boolean> {
	const groupedPath = durableDatabasePath(sessionFile);

	if (await pathExists(groupedPath)) {return true;}

	return pathExists(legacyDurableDatabasePath(sessionFile));
}

