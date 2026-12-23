/**
 * Persistent output bridge launched inside a Herdr pane or HC renderer terminal.
 *
 * It listens on the local Unix socket or Windows named pipe passed as argv[2].
 * TypeBox and Value module URLs resolved by the extension are passed as argv[3] and argv[4],
 * so this separate Node process uses the host-provided package without resolving it itself.
 * The extension sends newline-delimited JSON: `ping` probes the bridge, while
 * `append` writes its text to stdout (inherited from the pane) before acknowledging.
 * `reset` clears scrollback and the screen before a display slot changes occupants.
 * This keeps transcript contents off the pane's shell command line after startup.
 */
async function startRenderer() {
	const net = await import("node:net");
	const fs = await import("node:fs");
	const typeboxUrl = process.argv[3];
	const typeboxValueUrl = process.argv[4];

	if (typeboxUrl === undefined || typeboxUrl.length === 0 || typeboxValueUrl === undefined || typeboxValueUrl.length === 0) {
		process.stderr.write("durable-subagents: missing TypeBox module URLs for Herdr renderer\n");
		process.exit(1);
	}

	const { Type } = await import(typeboxUrl);
	const { Value } = await import(typeboxValueUrl);
	const recordSchema = Type.Record(Type.String(), Type.Unknown());
	const stringSchema = Type.String();
	const messageIdSchema = Type.Object({ id: Type.String() }, { additionalProperties: true });
	const socketPath = process.argv[2];

	if (socketPath === undefined || socketPath.length === 0) {
		process.stderr.write("durable-subagents: missing Herdr renderer socket path\n");
		process.exit(1);
	}

	if (process.platform !== "win32") {
		try {
			fs.unlinkSync(socketPath);
		} catch (error) {
			if (error.code !== "ENOENT") {throw error;}
		}
	}

	process.stdout.on("error", (error) => {
		if (error.code === "EPIPE") {
			server.close();

			return;
		}

		process.stderr.write(`durable-subagents: Herdr renderer stdout failed: ${error.message}\n`);
		process.exit(1);
	});

	const server = net.createServer((socket) => {
		socket.on("error", (error) => {
			if (error.code !== "EPIPE") {
				process.stderr.write(`durable-subagents: Herdr renderer socket failed: ${error.message}\n`);
			}
		});

		let buffered = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			buffered += chunk;
			let newline;

			while ((newline = buffered.indexOf("\n")) !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				handleMessage(socket, line);
			}
		});
	});

	function handleMessage(socket, line) {
		let message;

		try {
			message = JSON.parse(line);
		} catch {
			return socket.end(JSON.stringify({ ok: false, error: "invalid message" }) + "\n");
		}

		if (!Value.Check(messageIdSchema, message)) {
			return socket.end(JSON.stringify({ ok: false, error: "missing message id" }) + "\n");
		}

		const parsedMessage = Value.Check(recordSchema, message) ? message : undefined;
		const type = parsedMessage?.type;

		if (type === "ping") {
			return socket.end(JSON.stringify({ id: message.id, ok: true }) + "\n");
		}

		if (type !== "reset" && (type !== "append" || !Value.Check(stringSchema, parsedMessage?.text))) {
			return socket.end(JSON.stringify({ id: message.id, ok: false, error: "invalid output message" }) + "\n");
		}

		const text = type === "reset" ? "\u001b[3J\u001b[2J\u001b[H" : parsedMessage.text;
		process.stdout.write(text, (error) => {
			const response = { id: message.id, ok: error === null || error === undefined };

			if (error) {response.error = error.message;}

			socket.end(JSON.stringify(response) + "\n");
		});
	}

	server.on("error", (error) => {
		process.stderr.write(`durable-subagents: Herdr renderer failed: ${error.message}\n`);
		process.exit(1);
	});

	server.listen(socketPath, () => {
		if (process.platform !== "win32") {
			try {
				fs.chmodSync(socketPath, 0o600);
			} catch {
				// The socket can still be used if the platform does not allow chmod.
			}
		}
	});

	function cleanup() {
		if (server.listening) {server.close();}

		if (process.platform !== "win32") {
			try {
				fs.unlinkSync(socketPath);
			} catch {
				// The socket may already have been removed.
			}
		}
	}

	process.on("exit", cleanup);
	process.on("SIGINT", () => process.exit());
	process.on("SIGTERM", () => process.exit());
}

try {
	await startRenderer();
} catch (error) {
	process.stderr.write(`durable-subagents: Herdr renderer failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
