/* oxlint-disable anti-slop/require-readable-spacing, anti-slop/no-runtime-typeof */
/**
 * Post-publication smoke test for the npm-distributed Pi extension.
 *
 * The test is deliberately credential-free and isolated:
 * 1. Wait for the exact extension version to be visible through npm.
 * 2. Install a temporary copy of the latest Pi CLI.
 * 3. Create a temporary Pi agent directory so user settings/auth are not used.
 * 4. Install the exact npm package through Pi.
 * 5. Start Pi in RPC mode and verify the `/agents` command and `/agents help` response.
 * 6. Clean up the Pi process and temporary directories.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { npmExecutable, waitForExactNpmVersion } from "./npm-release.mjs";

// Match the extension command discovered through Pi RPC, not a prompt or skill with the same name.
export function hasAgentsCommand(commands) {
	return Array.isArray(commands)
		&& commands.some((command) => command?.name === "agents" && command?.source === "extension");
}

// Verify that `/agents help` reached the extension and emitted its expected notification text.
export function hasAgentsHelpNotify(records) {
	return Array.isArray(records) && records.some((record) => {
		if (record?.type !== "extension_ui_request" || record?.method !== "notify") {return false;}
		const text = typeof record.message === "string" ? record.message : "";
		return text.includes("Manage persistent named background agents") || text.includes("/agents help");
	});
}

export function hasWorkflowListNotify(records) {
	return Array.isArray(records) && records.some((record) => {
		if (record?.type !== "extension_ui_request" || record?.method !== "notify") {return false;}
		const text = typeof record.message === "string" ? record.message : "";
		return text.includes("Project workflow folder:") && text.includes("Trust state: untrusted");
	});
}

/**
 * Build an allowlisted environment for npm/Pi subprocesses.
 * Credential and secret variables are not inherited; only OS/Pi/locale basics remain.
 */
export function getCredentialFreeEnvironment(base = process.env, offline = true) {
	const allowedNames = new Set([
		"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC",
		"TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
		"APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
		"USER", "USERNAME", "LOGNAME",
		"LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM",
		"CI", "NO_COLOR", "PI_CODING_AGENT_DIR", "PI_OFFLINE",
	]);
	const env = { NO_COLOR: "1" };

	for (const [name, value] of Object.entries(base)) {
		if (allowedNames.has(name.toUpperCase()) && value !== undefined) {
			env[name] = value;
		}
	}

	env.NO_COLOR = "1";
	if (offline) {
		env.PI_OFFLINE = "1";
	} else {
		delete env.PI_OFFLINE;
	}
	return env;
}

// Run a short-lived setup command and retain stdout/stderr only for actionable failures.
function captured(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) {
		throw new Error(`Failed to start ${command}: ${result.error.message ?? String(result.error)}`);
	}
	if (result.status !== 0) {
		const output = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n").trim();
		throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status ?? "unknown"}).${output ? `\n${output}` : ""}`);
	}
	return result;
}

function formatCapture(label, text) {
	const value = text?.trim();
	return `${label}:\n${value || "<empty>"}`;
}

function smokeFailure(reason, { stdout = "", stderr = "", records = [] } = {}) {
	const protocol = records.length === 0
		? "<no protocol records>"
		: records.map((record) => JSON.stringify(record)).join("\n");
	return new Error([
		`Published npm smoke failure: ${reason}`,
		formatCapture("stdout", stdout),
		formatCapture("stderr", stderr),
		formatCapture("RPC records", protocol),
	].join("\n\n"));
}

/**
 * Stop a Pi RPC child gracefully, then SIGKILL it if it ignores SIGTERM.
 * Timers and exit listeners are cleared once the process is settled.
 */
export function stopRpcChild(child, { graceMs = 2000, killGraceMs = 500 } = {}) {
	return new Promise((resolve) => {
		const timers = { grace: undefined, kill: undefined };
		let settled = false;

		const settle = () => {
			if (settled) {return;}
			settled = true;
			if (timers.grace !== undefined) {clearTimeout(timers.grace);}
			if (timers.kill !== undefined) {clearTimeout(timers.kill);}
			if (typeof child.off === "function") {child.off("exit", onExit);}
			resolve();
		};

		const onExit = () => settle();
		if (child.exitCode !== null || child.signalCode !== null) {
			settle();
			return;
		}
		if (typeof child.on === "function") {child.on("exit", onExit);}

		try {child.stdin.end();} catch { /* stdin may already be closed. */ }
		if (settled) {return;}

		try {
			child.kill("SIGTERM");
		} catch {
			settle();
			return;
		}
		if (settled) {return;}

		timers.grace = setTimeout(() => {
			if (settled) {return;}
			try {
				child.kill("SIGKILL");
			} catch { /* process may already have exited. */ }
			timers.kill = setTimeout(settle, killGraceMs);
		}, graceMs);
	});
}

// Install a separate latest Pi CLI copy under the smoke-test temp directory.
async function installLatestPi(tempDirectory) {
	const cliDirectory = join(tempDirectory, "pi-cli");
	const npm = npmExecutable();
	process.stdout.write("Installing latest available Pi CLI (@earendil-works/pi-coding-agent@latest)...\n");
	captured(npm, ["install", "--prefix", cliDirectory, "@earendil-works/pi-coding-agent@latest", "--no-audit", "--no-fund"], {
		cwd: tempDirectory,
		timeout: 2 * 60 * 1000,
		env: getCredentialFreeEnvironment(process.env, false),
		shell: process.platform === "win32",
	});

	const piPackageDirectory = join(cliDirectory, "node_modules", "@earendil-works", "pi-coding-agent");
	const piManifest = JSON.parse(await readFile(join(piPackageDirectory, "package.json"), "utf8"));
	const piBinRelative = typeof piManifest.bin?.pi === "string" ? piManifest.bin.pi : "dist/bundle/cli.js";
	const piBin = join(piPackageDirectory, piBinRelative);
	const version = captured(process.execPath, [piBin, "--version"], {
		cwd: tempDirectory,
		timeout: 30 * 1000,
		env: getCredentialFreeEnvironment(),
	});
	const cliVersionText = (version.stdout ?? "").trim();
	process.stdout.write(`Resolved Pi CLI version: ${piManifest.version} (pi --version: ${cliVersionText || "<empty>"})\n`);

	return { piBin, piVersion: piManifest.version };
}

// Install the exact published npm package using Pi's normal package mechanism.
function piInstallPackage(piBin, agentDirectory, packageSpec) {
	process.stdout.write(`Installing exact extension package via Pi: npm:${packageSpec}\n`);
	const env = getCredentialFreeEnvironment({ ...process.env, PI_CODING_AGENT_DIR: agentDirectory }, false);
	const result = spawnSync(process.execPath, [piBin, "--agent-dir", agentDirectory, "install", `npm:${packageSpec}`], {
		cwd: agentDirectory,
		env,
		encoding: "utf8",
		timeout: 2 * 60 * 1000,
	});
	if (result.error) {
		throw new Error(`Failed to start Pi package install: ${result.error.message ?? String(result.error)}`);
	}
	if (result.status !== 0) {
		const output = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n").trim();
		throw new Error(`Pi package install failed for npm:${packageSpec} (exit ${result.status ?? "unknown"}).${output ? `\n${output}` : ""}`);
	}
	process.stdout.write(`Pi package install completed:\n${(result.stdout ?? "").trim() || "<empty>"}\n`);
}

/**
 * Exchange Pi RPC messages to verify command discovery and `/agents help` handling.
 * This intentionally does not start a model run or require provider credentials.
 */
async function runRpcSmoke(piBin, agentDirectory, timeoutMs = 60 * 1000) {
	const env = getCredentialFreeEnvironment({ ...process.env, PI_CODING_AGENT_DIR: agentDirectory });
	const child = spawn(process.execPath, [piBin, "--agent-dir", agentDirectory, "--mode", "rpc", "--no-session", "--no-approve"], {
		cwd: agentDirectory,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	let stdoutBuffer = "";
	const records = [];
	let getCommandsResponse = undefined;
	let promptResponse = undefined;
	let workflowCommandResponse = undefined;
	let notifySeen = false;
	let finished = false;
	let finishResolve;
	let finishReject;
	const finishedPromise = new Promise((resolve, reject) => {
		finishResolve = resolve;
		finishReject = reject;
	});

	const fail = (reason) => {
		if (finished) {return;}
		finished = true;
		finishReject(smokeFailure(reason, { stdout, stderr, records }));
	};

	const evaluate = () => {
		if (finished) {return;}
		if (getCommandsResponse !== undefined && promptResponse !== undefined && notifySeen &&
			workflowCommandResponse !== undefined && hasWorkflowListNotify(records)) {
			finished = true;
			finishResolve();
		}
	};

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
		stdoutBuffer += chunk;
		let newline;
		while ((newline = stdoutBuffer.indexOf("\n")) !== -1) {
			let line = stdoutBuffer.slice(0, newline);
			stdoutBuffer = stdoutBuffer.slice(newline + 1);
			if (line.endsWith("\r")) {line = line.slice(0, -1);}
			if (!line.trim()) {continue;}
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				fail(`Pi RPC emitted invalid JSONL on stdout: ${line}`);
				return;
			}
			records.push(record);

			if (record.type === "response" && record.id === "get-commands-1") {
				getCommandsResponse = record;
				if (!record.success) {
					fail(`get_commands failed: ${record.error ?? "unknown RPC error"}`);
					return;
				}
				const commands = record.data?.commands;
				if (!hasAgentsCommand(commands)) {
					fail(`get_commands did not include an extension command named "agents"`);
					return;
				}
				try {
					child.stdin.write(`${JSON.stringify({ id: "agents-help-1", type: "prompt", message: "/agents help" })}\n`);
				} catch (error) {
					fail(`Failed to send /agents help prompt: ${error instanceof Error ? error.message : String(error)}`);
				}
			}

			if (record.type === "response" && record.id === "agents-help-1") {
				promptResponse = record;
				if (!record.success) {
					fail(`/agents help prompt failed: ${record.error ?? "unknown RPC error"}`);
					return;
				}
				if (record.data?.disposition !== "handled") {
					fail(`/agents help prompt was not handled; disposition was ${JSON.stringify(record.data?.disposition)}.`);
					return;
				}
				try {
					child.stdin.write(`${JSON.stringify({ id: "agents-workflows-1", type: "prompt", message: "/agents workflows" })}\n`);
				} catch (error) {
					fail(`Failed to send /agents workflows prompt: ${error instanceof Error ? error.message : String(error)}`);
				}
			}

			if (record.type === "response" && record.id === "agents-workflows-1") {
				workflowCommandResponse = record;
				if (!record.success) {
					fail(`/agents workflows prompt failed: ${record.error ?? "unknown RPC error"}`);
					return;
				}
				if (record.data?.disposition !== "handled") {
					fail(`/agents workflows prompt was not handled; disposition was ${JSON.stringify(record.data?.disposition)}.`);
					return;
				}
			}

			if (record.type === "extension_ui_request" && record.method === "notify") {
				const text = typeof record.message === "string" ? record.message : "";
				if (text.includes("Manage persistent named background agents") || text.includes("/agents help")) {
					notifySeen = true;
				}
			}
			evaluate();
		}
	});

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {stderr += chunk;});
	child.on("error", (error) => fail(`Failed to start Pi RPC: ${error.message}`));
	child.on("exit", (code, signal) => {
		if (!finished) {
			fail(`Pi RPC exited before smoke verification completed (exit ${code ?? "unknown"}, signal ${signal ?? "none"}).`);
		}
	});

	let smokeTimeout;
	try {
		child.stdin.write(`${JSON.stringify({ id: "get-commands-1", type: "get_commands" })}\n`);
		smokeTimeout = setTimeout(() => {
			if (!finished) {
				fail(`Timed out after ${Math.ceil(timeoutMs / 1000)}s waiting for get_commands, /agents help, and /agents workflows verification.`);
			}
		}, timeoutMs);

		await finishedPromise;
		process.stdout.write("Published npm smoke verification passed: agents command, help, and package-backed workflow listing verified.\n");
	} finally {
		if (smokeTimeout !== undefined) {
			clearTimeout(smokeTimeout);
		}
		await stopRpcChild(child);
	}
}

/**
 * End-to-end entry point: poll npm, install latest Pi, install exact package,
 * run the credential-free RPC smoke, and always remove temporary files.
 */
export async function runPublishedNpmSmoke() {
	const tempDirectory = await mkdtemp(join(tmpdir(), "pi-durable-subagents-npm-smoke-"));
	try {
		const extensionManifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
		const packageSpec = `${extensionManifest.name}@${extensionManifest.version}`;
		process.stdout.write(`Waiting for exact published extension: ${packageSpec}\n`);
		await waitForExactNpmVersion({ name: extensionManifest.name, version: extensionManifest.version });

		const { piBin, piVersion } = await installLatestPi(tempDirectory);
		const agentDirectory = join(tempDirectory, "agent");
		await rm(agentDirectory, { recursive: true, force: true });
		await mkdir(agentDirectory, { recursive: true });
		piInstallPackage(piBin, agentDirectory, packageSpec);
		await runRpcSmoke(piBin, agentDirectory);
		process.stdout.write(`Smoke complete with Pi ${piVersion} and ${packageSpec}.\n`);
	} finally {
		await rm(tempDirectory, { recursive: true, force: true });
	}
}

const isDirectRun = process.argv[1] !== undefined
	&& import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
	try {
		await runPublishedNpmSmoke();
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
