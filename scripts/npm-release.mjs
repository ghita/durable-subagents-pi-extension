/* oxlint-disable anti-slop/require-readable-spacing, anti-slop/no-runtime-typeof */
/**
 * Shared npm publication helpers.
 *
 * Responsibilities:
 * - Look up one exact package name and version.
 * - Distinguish missing packages (E404) from persistent registry failures.
 * - Poll npm briefly after publication while registry indexes catch up.
 * - Publish only when an exact version is absent.
 */
import { spawnSync } from "node:child_process";

// Cross-platform npm executable name used for both lookups and publishes.
export function npmExecutable() {
	return process.platform === "win32" ? "npm.cmd" : "npm";
}

function formatLookupOutput(lookup) {
	return [lookup.stdout ?? "", lookup.stderr ?? ""].filter(Boolean).join("\n").trim();
}

// An npm E404, or the same meaning expressed as a 404/not-found result, means "missing version".
export function isNpmNotFound(lookup) {
	const output = formatLookupOutput(lookup);
	return lookup.status !== 0
		&& (output.includes("E404")
			|| /\b404\b/i.test(output)
			|| /not found|not in this registry/i.test(output));
}

// Network and registry outages may be temporary; these are the only lookup errors the polling loop retries.
export function isTransientNpmLookupError(error) {
	const message = error instanceof Error
		? `${error.message}\n${error.cause instanceof Error ? error.cause.message : ""}`
		: String(error);

	return /EAI_AGAIN|ECONN(?:RESET|REFUSED)|ENETUNREACH|ENOTFOUND|ETIMEDOUT|ESOCKETTIMEDOUT|socket hang up|temporary(?:ly)? unavailable|timed? ?out|DNS|network(?: is)? (?:unreachable|error)|getaddrinfo|connection (?:reset|refused|closed)|registry unavailable|fetch failed|(?:HTTP )?5\d\d|status(?: code)? 429|too many requests/i.test(message);
}

function extractedVersions(value) {
	if (typeof value === "string") {return [value];}
	if (typeof value === "number") {return [String(value)];}
	if (Array.isArray(value)) {return value.flatMap(extractedVersions);}
	if (value !== null && typeof value === "object") {
		return [value.version, value.versions].flatMap((part) => part === undefined ? [] : extractedVersions(part));
	}
	return [];
}

/**
 * Perform one bounded `npm view` lookup.
 * Returns `published: false` only for an exact-package 404; all other failures throw.
 */
export function lookupExactNpmVersion({
	name,
	version,
	spawn = spawnSync,
	npm = npmExecutable(),
	lookupTimeoutMs = 20 * 1000,
}) {
	if (!name || !version) {throw new Error("npm lookup requires both package name and exact version.");}

	const packageSpec = `${name}@${version}`;
	let lookup;
	try {
		lookup = spawn(npm, ["view", packageSpec, "version", "--json"], {
			encoding: "utf8",
			timeout: lookupTimeoutMs,
			killSignal: "SIGKILL",
			shell: process.platform === "win32",
		});
	} catch (error) {
		throw new Error(`Failed to run npm view for ${packageSpec}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}

	if (lookup.error) {
		const timedOut = lookup.error.code === "ETIMEDOUT"
			|| /timed? ?out/i.test(lookup.error.message ?? "");
		if (timedOut) {
			throw new Error(`npm lookup timed out after ${Math.ceil(lookupTimeoutMs / 1000)}s for ${packageSpec}.`);
		}
		throw new Error(`Failed to run npm view for ${packageSpec}: ${lookup.error.message ?? String(lookup.error)}`);
	}

	if (lookup.status === null && lookup.signal !== null && lookup.signal !== undefined) {
		throw new Error(`npm lookup timed out after ${Math.ceil(lookupTimeoutMs / 1000)}s for ${packageSpec} (signal ${lookup.signal}).`);
	}

	if (isNpmNotFound(lookup)) {
		return { published: false, packageSpec, lookup };
	}

	if (lookup.status !== 0) {
		const output = formatLookupOutput(lookup);
		throw new Error(`Unexpected npm lookup failure for ${packageSpec} (exit ${lookup.status ?? "unknown"}).${output ? `\n${output}` : ""}`);
	}

	const stdout = String(lookup.stdout ?? "").trim();
	if (!stdout) {
		throw new Error(`Unexpected empty npm view response for ${packageSpec}.`);
	}

	let parsed;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		throw new Error(`Unexpected non-JSON npm view response for ${packageSpec}: ${stdout}`, { cause: error });
	}

	const versions = extractedVersions(parsed);
	if (!versions.includes(version)) {
		throw new Error(`Unexpected npm view result for ${packageSpec}: expected exact version ${version}, received ${JSON.stringify(parsed)}.`);
	}

	return { published: true, packageSpec, lookup, resolvedVersion: version };
}

/**
 * Poll npm until an exact version is visible or the overall deadline expires.
 * Transient network/registry failures are retried; persistent lookup failures throw immediately.
 */
export async function waitForExactNpmVersion({
	name,
	version,
	timeoutMs = 5 * 60 * 1000,
	intervalMs = 10 * 1000,
	lookupTimeoutMs = 20 * 1000,
	lookup = lookupExactNpmVersion,
	now = Date.now,
	sleep = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }),
}) {
	const started = now();
	while (true) {
		const elapsedBeforeLookup = now() - started;
		if (elapsedBeforeLookup >= timeoutMs) {
			throw new Error(`Timed out after ${Math.ceil(timeoutMs / 1000)}s waiting for npm to resolve ${name}@${version}.`);
		}

		const remainingMs = timeoutMs - elapsedBeforeLookup;
		const perLookupMs = Math.min(lookupTimeoutMs, remainingMs);
		let result;
		try {
			result = await Promise.resolve(lookup({ name, version, lookupTimeoutMs: perLookupMs }));
		} catch (error) {
			if (!isTransientNpmLookupError(error)) {
				throw error;
			}
		}

		if (result?.published) {return result;}

		const elapsed = now() - started;
		if (elapsed >= timeoutMs) {
			throw new Error(`Timed out after ${Math.ceil(timeoutMs / 1000)}s waiting for npm to resolve ${name}@${version}.`);
		}

		await sleep(Math.min(intervalMs, timeoutMs - elapsed));
	}
}

/**
 * Publish a package only when one exact name/version lookup reports it missing.
 * Already-published versions are a successful no-op, making workflow reruns safe.
 */
export function publishIfExactMissing({
	name,
	version,
	publishArgs,
	publishedMessage,
	missingMessage,
	spawn = spawnSync,
	lookup = lookupExactNpmVersion,
	npm = npmExecutable(),
}) {
	const result = lookup({ name, version, spawn, npm });
	if (result.published) {
		process.stdout.write(`${publishedMessage ?? `${result.packageSpec} is already published; skipping publish.`}\n`);
		return false;
	}

	process.stdout.write(`${missingMessage ?? `${result.packageSpec} is missing; publishing it.`}\n`);
	let publish;
	try {
		publish = spawn(npm, publishArgs, {
			stdio: "inherit",
			shell: process.platform === "win32",
		});
	} catch (error) {
		throw new Error(`Failed to publish ${result.packageSpec}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	if (publish.error) {
		throw new Error(`Failed to publish ${result.packageSpec}: ${publish.error.message ?? String(publish.error)}`);
	}
	if (publish.status !== 0) {
		throw new Error(`npm publish failed for ${result.packageSpec} (exit ${publish.status ?? "unknown"}).`);
	}
	return true;
}
