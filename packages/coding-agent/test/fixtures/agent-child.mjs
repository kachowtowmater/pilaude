import { spawn } from "node:child_process";
import fs from "node:fs";

const doubleDash = process.argv.indexOf("--");
const rawPrompt = doubleDash >= 0 ? (process.argv[doubleDash + 1] ?? "") : "";
const task = rawPrompt.trim();
const argValue = (flag) => {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
};

const usageOf = (input, output, cacheRead, cacheWrite, totalCost) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totalCost, totalFromProvider: true },
});

const zeroUsage = () => usageOf(0, 0, 0, 0, 0);

const assistant = (text, options = {}) => ({
	role: "assistant",
	content: options.toolCall
		? [
				{ type: "text", text },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
			]
		: Array.isArray(text)
			? text.map((part) => ({ type: "text", text: part }))
			: [{ type: "text", text }],
	api: "openai-completions",
	provider: "fixture",
	model: options.model ?? "fixture-model",
	usage: options.usage ?? zeroUsage(),
	stopReason: options.stopReason ?? "stop",
	...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
	timestamp: Date.now(),
});

const emit = (event, onWritten) => process.stdout.write(`${JSON.stringify(event)}\n`, onWritten);
const emitMessage = (message, onWritten) => emit({ type: "message_end", message }, onWritten);

if (task.startsWith("record-argv:")) {
	const out = task.slice("record-argv:".length).split("\n")[0];
	fs.writeFileSync(out, JSON.stringify({ argv: process.argv, cwd: process.cwd() }));
	emitMessage(assistant("done"));
} else if (task.startsWith("@record-argv-at:")) {
	// The parent pads an @-leading prompt with a space so the CLI does not read it as an @file.
	const prompt = rawPrompt.trim();
	const out = prompt.slice("@record-argv-at:".length).split(/\s+/)[0];
	if (rawPrompt.startsWith("@")) {
		process.stderr.write("prompt was not padded\n");
		process.exitCode = 3;
	} else {
		fs.writeFileSync(out, JSON.stringify({ argv: process.argv, cwd: process.cwd() }));
		emitMessage(assistant("done"));
	}
} else if (task.startsWith("record-addendum:")) {
	const out = task.slice("record-addendum:".length);
	const addendumPath = argValue("--append-system-prompt");
	fs.writeFileSync(out, addendumPath ? fs.readFileSync(addendumPath, "utf8") : "");
	emitMessage(assistant("done"));
} else if (task === "final-multiple") {
	emitMessage({ role: "user", content: "user prompt", timestamp: 1 });
	emitMessage(assistant("working", { stopReason: "toolUse", toolCall: true }));
	emitMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "tool output" }],
		details: {},
		isError: false,
		timestamp: 2,
	});
	emitMessage(assistant(["final one", "final two"]));
} else if (task === "usage") {
	emitMessage(assistant("working", { stopReason: "toolUse", usage: usageOf(10, 5, 2, 1, 0.01) }));
	emitMessage(assistant("usage done", { usage: usageOf(20, 7, 3, 4, 0.02) }));
} else if (task === "max-turns") {
	let step = 0;
	const timer = setInterval(() => {
		emitMessage(
			assistant(`step ${step}`, {
				stopReason: "toolUse",
				usage: usageOf(1, 1, 0, 0, 0),
			}),
		);
		step++;
	}, 20);
} else if (task === "error") {
	process.stderr.write("stderr evidence\n");
	emitMessage(assistant("assistant evidence", { stopReason: "error", errorMessage: "provider evidence" }));
	process.exitCode = 1;
} else if (task === "model-error") {
	process.stderr.write("stderr evidence\n");
	emitMessage(assistant("assistant evidence", { stopReason: "error", errorMessage: "provider evidence" }));
} else if (task === "malformed") {
	process.stdout.write("not json\n");
	process.stdout.write(`${JSON.stringify({ type: "message_end" })}\n`);
	process.stdout.write(`${JSON.stringify({ type: "message_end", message: null })}\n`);
	process.stdout.write(
		`${JSON.stringify({ type: "message_end", message: { role: "assistant" } })}\n`,
	);
	process.stdout.write(
		`${JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "bad usage" }],
				stopReason: "stop",
				usage: { input: 1 },
			},
		})}\n`,
	);
	process.stdout.write(
		`${JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: "not-array",
				stopReason: "stop",
				usage: usageOf(1, 1, 0, 0, 0),
			},
		})}\n`,
	);
	process.stdout.write(
		`${JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "bad cost" }],
				stopReason: "stop",
				usage: { ...usageOf(1, 1, 0, 0, 0), cost: null },
			},
		})}\n`,
	);
	process.stdout.write(
		`${JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [null, { type: "text", text: 5 }, { type: "text", text: "ok" }, { type: "thinking", thinking: "x" }],
				stopReason: "stop",
				provider: "fixture",
				model: "fixture-model",
				usage: usageOf(1, 2, 0, 0, 0),
			},
		})}\n`,
	);
} else if (task === "utf8-split") {
	const content = JSON.stringify({ type: "message_end", message: assistant("héllo 世界 🚀") });
	const line = Buffer.from(`${content}\n`, "utf8");
	const cut = Buffer.byteLength(content.slice(0, content.indexOf("é")), "utf8") + 1;
	process.stdout.write(line.subarray(0, cut), () => {
		setTimeout(() => process.stdout.write(line.subarray(cut)), 10);
	});
} else if (task === "utf8-stderr-error") {
	const error = Buffer.from("stderr: 世界 é\n", "utf8");
	process.stderr.write(error.subarray(0, 9), () => {
		setTimeout(() => {
			process.stderr.write(error.subarray(9));
			process.exitCode = 1;
		}, 10);
	});
} else if (task === "max-turns-burst") {
	const lines = Array.from({ length: 25 }, (_, index) =>
		`${JSON.stringify({
			type: "message_end",
			message: assistant(`step ${index}`, { stopReason: "toolUse" }),
		})}\n`,
	).join("");
	process.stdout.write(lines, () => {
		setInterval(() => {}, 1000);
	});
} else if (task.startsWith("abort-tree:")) {
	const [pidFile, grandPidFile] = task.slice("abort-tree:".length).split("|");
	const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
	if (!grandchild.pid) process.exit(2);
	fs.writeFileSync(pidFile, String(process.pid));
	fs.writeFileSync(grandPidFile, String(grandchild.pid));
	emitMessage(assistant("partial", { stopReason: "toolUse" }));
	setInterval(() => {}, 1000);
} else if (task.startsWith("sigterm-child-grandchild-holds-pipe:")) {
	const [pidFile, grandPidFile] = task.slice("sigterm-child-grandchild-holds-pipe:".length).split("|");
	const grandchild = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); process.send?.('ready'); setInterval(() => {}, 1000);"],
		{ stdio: ["ignore", "inherit", "inherit", "ipc"] },
	);
	if (!grandchild.pid) process.exit(2);
	process.on("SIGTERM", () => process.exit(0));
	grandchild.once("message", () => {
		fs.writeFileSync(pidFile, String(process.pid));
		fs.writeFileSync(grandPidFile, String(grandchild.pid));
		emitMessage(assistant("partial", { stopReason: "toolUse" }));
	});
	setInterval(() => {}, 1000);
} else if (task.startsWith("sigterm-child-grandchild-nopipe:")) {
	const [pidFile, grandPidFile] = task.slice("sigterm-child-grandchild-nopipe:".length).split("|");
	const grandchild = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); process.send?.('ready'); setInterval(() => {}, 1000);"],
		{ stdio: ["ignore", "ignore", "ignore", "ipc"] },
	);
	if (!grandchild.pid) process.exit(2);
	process.on("SIGTERM", () => process.exit(0));
	grandchild.once("message", () => {
		fs.writeFileSync(pidFile, String(process.pid));
		fs.writeFileSync(grandPidFile, String(grandchild.pid));
		emitMessage(assistant("partial", { stopReason: "toolUse" }));
	});
	setInterval(() => {}, 1000);
} else if (task.startsWith("track-wait:")) {
	fs.writeFileSync(task.slice("track-wait:".length), String(process.pid));
	emitMessage(assistant("partial", { stopReason: "toolUse" }));
	setInterval(() => {}, 1000);
} else if (task === "signal") {
	process.kill(process.pid, "SIGTERM");
} else if (task === "large") {
	emitMessage(assistant(`${"x".repeat(60 * 1024)}\n${"line\n".repeat(2100)}`));
} else if (task.startsWith("ignore-sigterm:")) {
	process.on("SIGTERM", () => {});
	emitMessage(assistant("partial", { stopReason: "toolUse" }), () => {
		fs.writeFileSync(task.slice("ignore-sigterm:".length), String(process.pid));
	});
	setInterval(() => {}, 1000);
} else if (task.startsWith("tool-wait:")) {
	const [startFile, releaseFile] = task.slice("tool-wait:".length).split("|");
	fs.appendFileSync(startFile, `${process.pid}\n`);
	const timer = setInterval(() => {
		if (!fs.existsSync(releaseFile)) return;
		clearInterval(timer);
		emitMessage(assistant("finished"));
	}, 10);
} else {
	process.stderr.write(`Unknown fixture task: ${task}\n`);
	process.exitCode = 2;
}
