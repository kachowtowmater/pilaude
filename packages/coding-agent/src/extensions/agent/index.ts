/**
 * The opt-in `agent` tool as a built-in extension.
 *
 * Spawns one child `pi --mode json -p --no-session` process per call with an isolated context,
 * a fixed tool allowlist, and a type-specific addendum appended to the normal Pilaude prompt.
 * Two hardcoded types: `Explore` (read-only: read, grep, find, ls) and `general-purpose`
 * (read, bash, edit, write, grep, find, ls). `agent` is registered inactive (`defaultActive: false`)
 * and never appears in a child's tools (`--no-extensions` plus the `--tools` allowlist).
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AssistantMessage, TextContent, Usage } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { type TUnsafe, Type } from "typebox";
import { APP_NAME } from "../../config.ts";
import type { ExtensionAPI, ExtensionFactory, ExtensionToolContext } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "../../core/tools/truncate.ts";
import { isVirtualModel } from "../../core/virtual-models.ts";
import { trackDetachedChildPid, untrackDetachedChildPid } from "../../utils/shell.ts";
import {
	AGENT_SUBAGENT_TYPE_DESCRIPTION,
	AGENT_TOOL_DESCRIPTION,
	AGENT_TOOL_GUIDELINES,
	AGENT_TOOL_NAME,
	AGENT_TOOL_SNIPPET,
	AGENT_TYPE_NAMES,
	AGENT_TYPES,
	type AgentTypeConfig,
	type AgentTypeName,
	DEFAULT_AGENT_TYPE,
} from "./prompt.ts";

const MAX_CONCURRENT_CHILDREN = 4;
const KILL_GRACE_MS = 5000;
const MAX_STDERR_CHARS = 16 * 1024;
const SUPPORTS_PROCESS_GROUPS = process.platform !== "win32";

export interface AgentExtensionOptions {
	/** Child CLI invocation resolver; defaults to the current Pi entry point. Exposed for tests. */
	resolveInvocation?: (args: string[]) => { command: string; args: string[] };
	/** Grace period between SIGTERM and SIGKILL on abort/max-turns stops. Exposed for tests. */
	killGraceMs?: number;
}

export type AgentStatus = "running" | "completed" | "failed" | "aborted" | "max_turns";

export interface AgentUsageSummary {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** Context size of the child's last assistant turn, not a sum across turns. */
	contextTokens: number;
}

export interface AgentToolDetails {
	agentType: AgentTypeName;
	description: string;
	status: AgentStatus;
	exitCode: number | null;
	turns: number;
	usage: AgentUsageSummary;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	transcriptPath?: string;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

type SlotRelease = () => void;

let activeChildren = 0;
const childWaiters: Array<(release: SlotRelease) => void> = [];

function makeRelease(): SlotRelease {
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeChildren--;
		while (childWaiters.length > 0 && activeChildren < MAX_CONCURRENT_CHILDREN) {
			const next = childWaiters.shift();
			if (!next) break;
			activeChildren++;
			next(makeRelease());
		}
	};
}

function acquireChildSlot(signal?: AbortSignal): Promise<SlotRelease | undefined> {
	if (signal?.aborted) return Promise.resolve(undefined);
	if (activeChildren < MAX_CONCURRENT_CHILDREN) {
		activeChildren++;
		return Promise.resolve(makeRelease());
	}
	const { promise, resolve } = Promise.withResolvers<SlotRelease | undefined>();
	const waiter = (release: SlotRelease) => {
		signal?.removeEventListener("abort", onAbort);
		resolve(release);
	};
	const onAbort = () => {
		const index = childWaiters.indexOf(waiter);
		if (index >= 0) childWaiters.splice(index, 1);
		resolve(undefined);
	};
	if (signal) signal.addEventListener("abort", onAbort, { once: true });
	childWaiters.push(waiter);
	return promise;
}

function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values as unknown as T[number][],
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

const AgentParams = Type.Object({
	description: Type.String({ description: "Short (3-5 word) label for this delegated task" }),
	prompt: Type.String({
		description: "Complete task for the subagent; it starts with no access to this conversation",
	}),
	subagent_type: Type.Optional(
		StringEnum(AGENT_TYPE_NAMES, {
			description: AGENT_SUBAGENT_TYPE_DESCRIPTION,
			default: DEFAULT_AGENT_TYPE,
		}),
	),
});

function createZeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsage(total: Usage, usage: Usage): void {
	total.input += usage.input;
	total.output += usage.output;
	total.cacheRead += usage.cacheRead;
	total.cacheWrite += usage.cacheWrite;
	total.totalTokens += usage.totalTokens;
	total.cost.input += usage.cost.input;
	total.cost.output += usage.cost.output;
	total.cost.cacheRead += usage.cost.cacheRead;
	total.cost.cacheWrite += usage.cost.cacheWrite;
	total.cost.total += usage.cost.total;
	if (usage.cacheWrite1h !== undefined) total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
	if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
	if (usage.imageOutput !== undefined) total.imageOutput = (total.imageOutput ?? 0) + usage.imageOutput;
}

function summarizeUsage(total: Usage, contextTokens: number): AgentUsageSummary {
	return {
		input: total.input,
		output: total.output,
		cacheRead: total.cacheRead,
		cacheWrite: total.cacheWrite,
		cost: total.cost.total,
		contextTokens,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isValidUsage(value: unknown): value is Usage {
	if (!isRecord(value)) return false;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
		if (!isFiniteNumber(value[key])) return false;
	}
	for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
		if (value[key] !== undefined && !isFiniteNumber(value[key])) return false;
	}
	const cost = value.cost;
	if (!isRecord(cost)) return false;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		if (!isFiniteNumber(cost[key])) return false;
	}
	if (cost.totalFromProvider !== undefined && typeof cost.totalFromProvider !== "boolean") return false;
	return true;
}

function isValidAssistantMessage(value: Record<string, unknown>): value is Record<string, unknown> & AssistantMessage {
	if (!Array.isArray(value.content)) return false;
	if (typeof value.stopReason !== "string") return false;
	if (!isValidUsage(value.usage)) return false;
	for (const key of ["provider", "model", "responseModel", "thinkingLevel", "errorMessage"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "string") return false;
	}
	return true;
}

function getFinalText(message: AssistantMessage | undefined): string {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((part): part is TextContent => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function fitNoticeToBudget(notice: string): string {
	if (Buffer.byteLength(notice, "utf8") <= DEFAULT_MAX_BYTES) return notice;
	const truncated = Buffer.from(notice, "utf8").subarray(0, DEFAULT_MAX_BYTES).toString("utf8");
	return truncated.replace(/\uFFFD+$/u, "");
}

function truncateModelOutput(output: string, transcriptPath: string | undefined): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;
	const transcript = transcriptPath ? ` Full child transcript: ${transcriptPath}.` : "";
	let maxBodyBytes = DEFAULT_MAX_BYTES;
	let body = truncateHead(output, { maxLines: DEFAULT_MAX_LINES - 2, maxBytes: maxBodyBytes });
	let notice = `[Output truncated: ${initial.totalBytes - body.outputBytes} bytes omitted.${transcript}]`;
	for (let attempt = 0; attempt < 6; attempt++) {
		const bodyBytes = body.content ? Buffer.byteLength(body.content, "utf8") + 2 : 0;
		const combined = bodyBytes + Buffer.byteLength(notice, "utf8");
		if (combined <= DEFAULT_MAX_BYTES) {
			return body.content ? `${body.content}\n\n${notice}` : notice;
		}
		maxBodyBytes -= combined - DEFAULT_MAX_BYTES;
		if (maxBodyBytes <= 0) {
			return fitNoticeToBudget(notice);
		}
		body = truncateHead(output, { maxLines: DEFAULT_MAX_LINES - 2, maxBytes: maxBodyBytes });
		notice = `[Output truncated: ${initial.totalBytes - body.outputBytes} bytes omitted.${transcript}]`;
	}
	const bodyBytes = body.content ? Buffer.byteLength(body.content, "utf8") + 2 : 0;
	if (body.content && bodyBytes + Buffer.byteLength(notice, "utf8") <= DEFAULT_MAX_BYTES) {
		return `${body.content}\n\n${notice}`;
	}
	return fitNoticeToBudget(notice);
}

function buildFailureEvidence(
	errorMessage: string | undefined,
	terminationSignal: NodeJS.Signals | null,
	stderr: string,
	finalText: string,
): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};
	add("Error", errorMessage);
	add("Signal", terminationSignal ?? undefined);
	add("stderr", stderr);
	add("Assistant output", finalText);
	return evidence.join("\n\n") || "(no output)";
}

function isTerminalStopReason(stopReason: AssistantMessage["stopReason"]): boolean {
	return stopReason === "stop" || stopReason === "length" || stopReason === "error" || stopReason === "aborted";
}

interface ChildModelSelection {
	model?: { provider: string; id: string };
	thinkingLevel?: string;
	error?: string;
}

interface BranchPhysicalModel {
	provider: string;
	id: string;
	thinkingLevel?: string;
}

function resolveBranchPhysicalModel(ctx: ExtensionToolContext): BranchPhysicalModel | undefined {
	let branch: readonly SessionEntry[] = [];
	try {
		branch = ctx.sessionManager?.getBranch?.() ?? [];
	} catch {
		return undefined;
	}
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		if (isVirtualModel(message)) continue;
		if (typeof message.provider !== "string" || typeof message.model !== "string") continue;
		if (!message.provider || !message.model) continue;
		return {
			provider: message.provider,
			id: message.model,
			...(typeof message.thinkingLevel === "string" ? { thinkingLevel: message.thinkingLevel } : {}),
		};
	}
	return undefined;
}

function resolveChildModel(ctx: ExtensionToolContext): ChildModelSelection {
	let model: ChildModelSelection["model"];
	let thinkingLevel: string | undefined = ctx.thinkingLevel;
	if (ctx.model && isVirtualModel(ctx.model)) {
		const physical = resolveBranchPhysicalModel(ctx);
		if (physical) {
			model = { provider: physical.provider, id: physical.id };
			if (physical.thinkingLevel) thinkingLevel = physical.thinkingLevel;
		}
	} else if (ctx.model) {
		model = { provider: ctx.model.provider, id: ctx.model.id };
	}
	if (model) {
		const registry = ctx.modelRegistry as
			| { isStaticModel?: (provider: string, modelId: string) => boolean }
			| undefined;
		const isStatic =
			typeof registry?.isStaticModel === "function" ? registry.isStaticModel(model.provider, model.id) : true;
		if (!isStatic) {
			return {
				error:
					`Subagent cannot use model "${model.provider}/${model.id}": the isolated child runs with --no-extensions ` +
					`and can only resolve built-in providers and providers configured in models.json. ` +
					`Configure this provider in models.json or select a static model.`,
			};
		}
	}
	return { model, thinkingLevel };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: APP_NAME, args };
}

function sanitizeFilePart(value: string): string {
	const cleaned = value.replace(/[^\w.-]+/g, "_").slice(0, 80);
	return cleaned || "call";
}

/** Write the child addendum to a private temp file and return its path and directory. */
async function writeAddendumTempFile(addendum: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pilaude-agent-"));
	const filePath = path.join(dir, "addendum.md");
	await fs.promises.writeFile(filePath, addendum, { encoding: "utf-8", mode: 0o600 });
	try {
		await fs.promises.chmod(dir, 0o700);
		await fs.promises.chmod(filePath, 0o600);
	} catch {
		/* ignore permission hardening failures */
	}
	return { dir, filePath };
}

async function removeTempDir(dir: string): Promise<void> {
	try {
		await fs.promises.rm(dir, { recursive: true, force: true });
	} catch {
		/* ignore cleanup failures */
	}
}

export function createAgentExtension(options: AgentExtensionOptions = {}): ExtensionFactory {
	const resolveInvocation = options.resolveInvocation ?? getPiInvocation;
	const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name: AGENT_TOOL_NAME,
			label: "Agent",
			description: AGENT_TOOL_DESCRIPTION,
			promptSnippet: AGENT_TOOL_SNIPPET,
			promptGuidelines: [...AGENT_TOOL_GUIDELINES],
			parameters: AgentParams,
			defaultActive: false,

			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const requestedType = params.subagent_type ?? DEFAULT_AGENT_TYPE;
				const cfg = (AGENT_TYPES as Record<string, AgentTypeConfig | undefined>)[requestedType];
				if (!cfg) {
					const errorMessage = `Unknown subagent_type "${String(requestedType)}". Available types: ${AGENT_TYPE_NAMES.join(", ")}.`;
					return {
						content: [{ type: "text", text: errorMessage }],
						details: {
							agentType: DEFAULT_AGENT_TYPE,
							description: params.description,
							status: "failed",
							exitCode: null,
							turns: 0,
							usage: summarizeUsage(createZeroUsage(), 0),
							errorMessage,
						} satisfies AgentToolDetails,
						isError: true,
					};
				}
				const agentType = requestedType as AgentTypeName;

				const makeDetails = (
					status: AgentStatus,
					fields: Partial<Omit<AgentToolDetails, "agentType" | "description" | "status">> = {},
				): AgentToolDetails => ({
					agentType,
					description: params.description,
					status,
					exitCode: null,
					turns: 0,
					usage: summarizeUsage(createZeroUsage(), 0),
					...fields,
				});

				if (signal?.aborted) {
					const errorMessage = "Subagent was aborted before starting";
					return {
						content: [{ type: "text", text: errorMessage }],
						details: makeDetails("aborted", { errorMessage }),
						isError: true,
					};
				}

				const childModel = resolveChildModel(ctx);
				if (childModel.error) {
					return {
						content: [{ type: "text", text: childModel.error }],
						details: makeDetails("failed", { errorMessage: childModel.error }),
						isError: true,
					};
				}

				const release = await acquireChildSlot(signal);
				if (!release) {
					const errorMessage = "Subagent was aborted before starting";
					return {
						content: [{ type: "text", text: errorMessage }],
						details: makeDetails("aborted", { errorMessage }),
						isError: true,
					};
				}

				let tempDir: string | undefined;
				let transcriptFd: number | undefined;
				const transcriptDir = safeSessionDir(ctx);
				const transcriptFile = transcriptDir
					? path.join(transcriptDir, "subagents", `agent-${sanitizeFilePart(toolCallId)}.jsonl`)
					: undefined;

				const state = {
					turns: 0,
					usage: createZeroUsage(),
					lastAssistant: undefined as AssistantMessage | undefined,
					stderr: "",
					contextTokens: 0,
					allCostFromProvider: true,
				};

				const ensureTranscript = (): string | undefined => {
					if (!transcriptFile || transcriptFd !== undefined) return transcriptFile;
					try {
						const dir = path.dirname(transcriptFile);
						fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
						try {
							fs.chmodSync(dir, 0o700);
						} catch {
							/* ignore permission hardening failures */
						}
						transcriptFd = fs.openSync(transcriptFile, "a", 0o600);
						try {
							fs.fchmodSync(transcriptFd, 0o600);
						} catch {
							/* ignore permission hardening failures */
						}
					} catch {
						transcriptFd = undefined;
						return undefined;
					}
					return transcriptFile;
				};

				const writeTranscript = (line: string): void => {
					const file = ensureTranscript();
					if (!file || transcriptFd === undefined) return;
					try {
						fs.writeSync(transcriptFd, `${line}\n`);
					} catch {
						/* ignore transcript write failures */
					}
				};

				const emitUpdate = () => {
					if (!onUpdate) return;
					onUpdate({
						content: [{ type: "text", text: getFinalText(state.lastAssistant) || "(running...)" }],
						details: makeDetails("running", {
							turns: state.turns,
							usage: summarizeUsage(state.usage, state.contextTokens),
							transcriptPath: transcriptFd !== undefined ? transcriptFile : undefined,
						}),
					});
				};

				try {
					const tmp = await writeAddendumTempFile(cfg.addendum);
					tempDir = tmp.dir;
					const args: string[] = [
						"--mode",
						"json",
						"-p",
						"--no-session",
						"--no-extensions",
						"--no-mcp",
						"--tools",
						cfg.tools.join(","),
					];
					if (childModel.model) args.push("--model", `${childModel.model.provider}/${childModel.model.id}`);
					if (childModel.thinkingLevel) args.push("--thinking", childModel.thinkingLevel);
					args.push(
						typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted() ? "--approve" : "--no-approve",
					);
					args.push("--append-system-prompt", tmp.filePath);
					// `--` ends option parsing. A leading `@` would still be read as an @file include, so pad it.
					const promptArg = params.prompt.startsWith("@") ? ` ${params.prompt}` : params.prompt;
					args.push("--", promptArg);

					let aborted = false;
					let maxTurnsExceeded = false;
					let killTimer: NodeJS.Timeout | undefined;

					const { promise: outcomePromise, resolve: resolveOutcome } = Promise.withResolvers<ProcessOutcome>();
					let settled = false;
					let closed = false;
					let proc: ChildProcess | undefined;
					let buffer = "";

					const finish = (result: ProcessOutcome) => {
						if (settled) return;
						settled = true;
						closed = true;
						// If a kill escalation is pending, keep the process group tracked until the
						// SIGKILL timer fires so descendants that outlive the direct child are reaped.
						if (!killTimer && proc?.pid !== undefined) untrackDetachedChildPid(proc.pid);
						if (signal) signal.removeEventListener("abort", abortProcess);
						resolveOutcome(result);
					};

					const signalChildTree = (signal: NodeJS.Signals): boolean => {
						if (!proc || proc.pid === undefined) return false;
						if (SUPPORTS_PROCESS_GROUPS) {
							// Signal the whole group even if the direct child already exited: descendants may
							// ignore SIGTERM and hold the child's pipes open, keeping `close` from firing.
							try {
								process.kill(-proc.pid, signal);
								return true;
							} catch {
								/* fall back to signaling the direct child if it is still alive */
							}
						}
						if (proc.exitCode !== null || proc.signalCode !== null) return false;
						try {
							return proc.kill(signal);
						} catch {
							return false;
						}
					};

					const killChild = (reason: "abort" | "max_turns") => {
						if (reason === "abort") aborted = true;
						else maxTurnsExceeded = true;
						if (closed || !proc) return;
						if (!signalChildTree("SIGTERM")) return;
						if (!killTimer) {
							killTimer = setTimeout(() => {
								killTimer = undefined;
								// Escalate to the whole group even if the direct child already exited:
								// descendants that ignore SIGTERM and do not hold the pipes would otherwise survive.
								if (proc) signalChildTree("SIGKILL");
								if (proc?.pid !== undefined) untrackDetachedChildPid(proc.pid);
							}, killGraceMs);
						}
					};

					const abortProcess = () => killChild("abort");

					const processLine = (line: string) => {
						if (aborted || maxTurnsExceeded) return;
						if (!line.trim()) return;
						let parsed: unknown;
						try {
							parsed = JSON.parse(line);
						} catch {
							return;
						}
						if (!isRecord(parsed) || parsed.type !== "message_end") return;
						const eventMessage = parsed.message;
						if (!isRecord(eventMessage)) return;
						if (
							eventMessage.role !== "user" &&
							eventMessage.role !== "assistant" &&
							eventMessage.role !== "toolResult"
						) {
							return;
						}
						if (eventMessage.role === "assistant" && !isValidAssistantMessage(eventMessage)) return;
						writeTranscript(JSON.stringify({ type: "message_end", message: eventMessage }));
						if (eventMessage.role !== "assistant") return;
						const message = eventMessage as unknown as AssistantMessage;
						state.turns++;
						addUsage(state.usage, message.usage);
						state.allCostFromProvider &&= message.usage.cost.totalFromProvider === true;
						state.contextTokens = message.usage.totalTokens;
						state.lastAssistant = message;
						emitUpdate();
						if (state.turns >= cfg.maxTurns && !isTerminalStopReason(message.stopReason) && !maxTurnsExceeded) {
							killChild("max_turns");
						}
					};

					try {
						const invocation = resolveInvocation(args);
						proc = spawn(invocation.command, invocation.args, {
							cwd: ctx.cwd,
							shell: false,
							stdio: ["ignore", "pipe", "pipe"],
							...(SUPPORTS_PROCESS_GROUPS ? { detached: true } : {}),
						});
					} catch (error) {
						finish({
							code: null,
							signal: null,
							spawnError: error instanceof Error ? error : new Error(String(error)),
						});
					}

					if (proc) {
						if (proc.pid !== undefined) trackDetachedChildPid(proc.pid);
						const stdoutDecoder = new StringDecoder("utf8");
						const stderrDecoder = new StringDecoder("utf8");
						const processStdoutText = (text: string) => {
							if (!text || aborted || maxTurnsExceeded) return;
							const lines = (buffer + text).split("\n");
							buffer = lines.pop() ?? "";
							for (const line of lines) {
								processLine(line);
								if (aborted || maxTurnsExceeded) {
									buffer = "";
									return;
								}
							}
						};
						const appendStderr = (text: string) => {
							if (!text) return;
							state.stderr += text;
							if (state.stderr.length > MAX_STDERR_CHARS) {
								state.stderr = state.stderr.slice(-MAX_STDERR_CHARS);
							}
						};
						proc.stdout?.on("data", (data: Buffer | string) => {
							processStdoutText(typeof data === "string" ? data : stdoutDecoder.write(data));
						});
						proc.stderr?.on("data", (data: Buffer | string) => {
							appendStderr(typeof data === "string" ? data : stderrDecoder.write(data));
						});
						proc.on("close", (code, terminationSignal) => {
							processStdoutText(stdoutDecoder.end());
							if (buffer.trim()) processLine(buffer);
							buffer = "";
							appendStderr(stderrDecoder.end());
							finish({ code, signal: terminationSignal });
						});
						proc.on("error", (error) => {
							finish({ code: null, signal: null, spawnError: error });
						});
					}

					if (signal) {
						if (signal.aborted) abortProcess();
						else signal.addEventListener("abort", abortProcess, { once: true });
					}

					const outcome = await outcomePromise;

					const lastAssistant = state.lastAssistant;
					const finalText = getFinalText(lastAssistant);
					const stopReason: string | undefined = lastAssistant?.stopReason;
					let errorMessage: string | undefined = lastAssistant?.errorMessage;
					let status: AgentStatus;

					if (aborted) {
						status = "aborted";
						errorMessage ||= "Subagent was aborted";
					} else if (maxTurnsExceeded) {
						status = "max_turns";
						errorMessage ||= `Subagent stopped after ${cfg.maxTurns} turns: max turns limit reached.`;
					} else if (outcome.spawnError) {
						status = "failed";
						errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
					} else if (outcome.signal) {
						status = "failed";
						errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
					} else if (outcome.code !== 0) {
						status = "failed";
						errorMessage ||= `Subagent exited with code ${outcome.code}`;
					} else if (lastAssistant?.stopReason === "aborted") {
						status = "aborted";
						errorMessage ||= "Subagent was aborted";
					} else if (lastAssistant?.stopReason === "error") {
						status = "failed";
						errorMessage ||= "Subagent stopped with an error";
					} else {
						status = "completed";
						errorMessage = undefined;
					}

					const provider = lastAssistant?.provider ?? childModel.model?.provider ?? ctx.model?.provider;
					const model =
						lastAssistant?.responseModel ?? lastAssistant?.model ?? childModel.model?.id ?? ctx.model?.id;
					if (state.turns > 0 && provider && model) {
						if (state.allCostFromProvider) state.usage.cost.totalFromProvider = true;
						pi.appendUsage?.({
							kind: "subagent",
							provider,
							model,
							usage: state.usage,
							note: agentType,
						});
					}

					const transcriptPath = transcriptFd !== undefined ? transcriptFile : undefined;
					const details: AgentToolDetails = makeDetails(status, {
						exitCode: outcome.code,
						turns: state.turns,
						usage: summarizeUsage(state.usage, state.contextTokens),
						...(model ? { model } : {}),
						...(stopReason ? { stopReason } : {}),
						...(errorMessage ? { errorMessage } : {}),
						...(transcriptPath ? { transcriptPath } : {}),
					});

					const isFailed = status !== "completed";
					const rawContent = isFailed
						? buildFailureEvidence(errorMessage, outcome.signal, state.stderr, finalText)
						: finalText || "(no output)";
					const content = truncateModelOutput(rawContent, transcriptPath);
					return {
						content: [{ type: "text", text: content }],
						details,
						...(isFailed ? { isError: true } : {}),
					};
				} catch (error) {
					const errorMessage = `Failed to run subagent: ${error instanceof Error ? error.message : String(error)}`;
					return {
						content: [{ type: "text", text: errorMessage }],
						details: makeDetails("failed", {
							turns: state.turns,
							usage: summarizeUsage(state.usage, state.contextTokens),
							errorMessage,
						}),
						isError: true,
					};
				} finally {
					release();
					if (transcriptFd !== undefined) {
						try {
							fs.closeSync(transcriptFd);
						} catch {
							/* ignore */
						}
					}
					if (tempDir) await removeTempDir(tempDir);
				}
			},

			renderCall(args, theme, context) {
				const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
				const agentType = args.subagent_type ?? DEFAULT_AGENT_TYPE;
				const description = typeof args.description === "string" ? args.description : "";
				const summary =
					`${theme.fg("toolTitle", theme.bold(AGENT_TOOL_NAME))} ${theme.fg("accent", agentType)}` +
					(description ? ` ${theme.fg("toolOutput", description)}` : "");
				text.setText(summary);
				return text;
			},

			renderResult(result, options, theme, context) {
				const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
				const details = result.details as AgentToolDetails | undefined;
				const status = details?.status ?? (result.isError ? "failed" : "completed");
				const statusColor = status === "completed" ? "success" : status === "running" ? "warning" : "error";
				const parts: string[] = [theme.fg(statusColor, status)];
				if (details) {
					if (details.turns > 0) {
						parts.push(theme.fg("dim", `${details.turns} turn${details.turns === 1 ? "" : "s"}`));
					}
					const usage = details.usage;
					if (usage && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) {
						const tokens = [`↑${usage.input}`, `↓${usage.output}`];
						if (usage.cacheRead) tokens.push(`R${usage.cacheRead}`);
						if (usage.cacheWrite) tokens.push(`W${usage.cacheWrite}`);
						parts.push(theme.fg("dim", tokens.join(" ")));
					}
					if (details.errorMessage && status !== "completed") {
						parts.push(theme.fg("error", details.errorMessage));
					}
					if (options.expanded && details.transcriptPath) {
						parts.push(theme.fg("muted", details.transcriptPath));
					}
				}
				text.setText(parts.join(theme.fg("muted", " · ")));
				return text;
			},
		});
	};
}

function safeSessionDir(ctx: ExtensionToolContext): string | undefined {
	try {
		const dir = ctx.sessionManager?.getSessionDir?.();
		return dir || undefined;
	} catch {
		return undefined;
	}
}

export default createAgentExtension();
