import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../src/core/tools/truncate.ts";
import { getUsageCostBreakdown } from "../src/core/usage-totals.ts";
import { VIRTUAL_MODEL_API } from "../src/core/virtual-models.ts";
import { type AgentToolDetails, createAgentExtension } from "../src/extensions/agent/index.ts";
import {
	AGENT_TOOL_GUIDELINES,
	AGENT_TOOL_SNIPPET,
	AGENT_TYPE_NAMES,
	AGENT_TYPES,
} from "../src/extensions/agent/prompt.ts";
import { killTrackedDetachedChildren } from "../src/utils/shell.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const AGENT_FIXTURE_PATH = fileURLToPath(new URL("./fixtures/agent-child.mjs", import.meta.url));
const fixtureInvocation = (args: string[]) => ({
	command: process.execPath,
	args: [AGENT_FIXTURE_PATH, ...args],
});
const STATIC_FAUX_MODELS = {
	providers: {
		faux: {
			baseUrl: "http://127.0.0.1:1",
			apiKey: "faux-key",
			api: "faux",
			models: [{ id: "faux-1", name: "Faux Model" }],
		},
	},
};

function resultText(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function detailsOf(result: AgentToolResult<unknown>): AgentToolDetails {
	return result.details as AgentToolDetails;
}

function createTool(options: { killGraceMs?: number } = {}): {
	tool: ToolDefinition;
	appendUsage: Mock;
} {
	let registered: ToolDefinition | undefined;
	const appendUsage = vi.fn();
	const api = {
		registerTool(tool: ToolDefinition) {
			registered = tool;
		},
		appendUsage,
	} as unknown as ExtensionAPI;
	createAgentExtension({ resolveInvocation: fixtureInvocation, ...options })(api);
	if (!registered) throw new Error("agent extension did not register its tool");
	return { tool: registered, appendUsage };
}

function createContext(cwd: string, overrides: Partial<ExtensionToolContext> = {}): ExtensionToolContext {
	return {
		cwd,
		hasUI: false,
		model: { provider: "test", id: "dispatch-alias" },
		thinkingLevel: "high",
		isProjectTrusted: () => false,
		sessionManager: { getSessionDir: () => "" },
		...overrides,
	} as unknown as ExtensionToolContext;
}

function agentParams(prompt: string, overrides: JsonObject = {}): JsonObject {
	return { description: "delegate task", prompt, ...overrides };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForProcessExit(pid: number, timeoutMs = 1000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (isProcessAlive(pid) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return !isProcessAlive(pid);
}

function readRecorded(file: string): { argv: string[]; cwd?: string } {
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!parsed || typeof parsed !== "object" || !("argv" in parsed) || !Array.isArray(parsed.argv)) {
		throw new Error(`Invalid recorded invocation in ${file}`);
	}
	const argv = parsed.argv.filter((item): item is string => typeof item === "string");
	const cwd = "cwd" in parsed && typeof parsed.cwd === "string" ? parsed.cwd : undefined;
	return { argv, cwd };
}

function renderResultText(tool: ToolDefinition, result: AgentToolResult<unknown>, expanded = false): string {
	if (!tool.renderResult) throw new Error("agent tool has no result renderer");
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as never;
	const component = tool.renderResult(result, { expanded, isPartial: false }, theme, {
		args: {},
		state: {},
		lastComponent: undefined,
		invalidate: () => {},
		toolCallId: "test",
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyText: () => "",
		keyHint: (_keybinding: string, description: string) => description,
	});
	return component.render(160).join("\n");
}

describe("agent extension", () => {
	let tempDir: string;
	let tool: ToolDefinition;
	let appendUsage: ReturnType<typeof vi.fn>;
	let ctx: ExtensionToolContext;
	const harnesses: Harness[] = [];

	function executeAgent(
		params: Record<string, unknown>,
		options: {
			signal?: AbortSignal;
			context?: ExtensionToolContext;
			onUpdate?: (result: AgentToolResult<unknown>) => void;
			toolCallId?: string;
		} = {},
	): Promise<AgentToolResult<unknown>> {
		return tool.execute(
			options.toolCallId ?? "call-1",
			params as never,
			options.signal,
			options.onUpdate,
			options.context ?? ctx,
		);
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-agent-test-"));
		const created = createTool();
		tool = created.tool;
		appendUsage = created.appendUsage;
		ctx = createContext(tempDir);
	});

	afterEach(() => {
		vi.useRealTimers();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("registration and prompt coupling", () => {
		it("registers an inactive agent tool with prompt metadata and both types", () => {
			expect(tool.name).toBe("agent");
			expect(tool.defaultActive).toBe(false);
			expect(tool.promptSnippet).toBe(AGENT_TOOL_SNIPPET);
			expect(tool.promptGuidelines).toEqual(AGENT_TOOL_GUIDELINES);
			expect(AGENT_TYPE_NAMES).toEqual(["Explore", "general-purpose"]);
			const schema = tool.parameters as {
				required?: string[];
				properties?: { subagent_type?: { enum?: string[]; default?: string } };
			};
			expect(schema.required?.sort()).toEqual(["description", "prompt"]);
			expect(schema.properties?.subagent_type?.enum).toEqual(["Explore", "general-purpose"]);
			expect(schema.properties?.subagent_type?.default).toBe("general-purpose");
		});

		it("keeps agent guidelines free of undeclared parent tools and inside the size budget", () => {
			const text = [AGENT_TOOL_SNIPPET, ...AGENT_TOOL_GUIDELINES].join(" ");
			for (const name of ["grep", "find", "ls", "powershell"]) {
				expect(text).not.toMatch(new RegExp(`\\b${name}\\b`, "i"));
			}
			expect(text).toContain("read, or a shell search command");
			expect(AGENT_TOOL_GUIDELINES.join("").length).toBeLessThanOrEqual(450);
		});

		it("keeps the default tool set read/bash/edit/write and omits agent prompt text until active", async () => {
			const harness = await createHarness({
				extensionFactories: [createAgentExtension({ resolveInvocation: fixtureInvocation })],
			});
			harnesses.push(harness);

			const inactivePrompt = harness.session.systemPrompt;
			expect(harness.session.getActiveToolNames()).toEqual(["read", "bash", "edit", "write"]);
			expect(inactivePrompt).not.toContain(AGENT_TOOL_SNIPPET);
			for (const guideline of AGENT_TOOL_GUIDELINES) {
				expect(inactivePrompt).not.toContain(guideline);
			}

			harness.session.setActiveToolsByName(["read", "bash", "edit", "write", "agent"]);
			const prompt = harness.session.systemPrompt;
			expect(prompt).toContain(`- agent: ${AGENT_TOOL_SNIPPET}`);
			for (const guideline of AGENT_TOOL_GUIDELINES) {
				expect(prompt.split(guideline).length - 1).toBe(1);
			}
			expect(prompt.length - inactivePrompt.length).toBeLessThanOrEqual(700);
			expect(prompt).not.toMatch(/Anthropic|Claude Code/);
			for (const text of [AGENT_TOOL_SNIPPET, ...AGENT_TOOL_GUIDELINES]) {
				expect(text).not.toMatch(/Anthropic|Claude Code/);
			}
		});

		it("never puts agent in a type's tool allowlist and filters the extension tool out of a child tool set", async () => {
			for (const type of AGENT_TYPE_NAMES) {
				expect(AGENT_TYPES[type].tools).not.toContain("agent");
			}
			expect(AGENT_TYPES.Explore.tools).toEqual(["read", "grep", "find", "ls"]);
			expect(AGENT_TYPES["general-purpose"].tools).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);

			// Mirrors the child's `--tools read,grep,find,ls` allowlist with the agent extension loaded.
			const harness = await createHarness({
				extensionFactories: [createAgentExtension({ resolveInvocation: fixtureInvocation })],
				allowedToolNames: ["read", "grep", "find", "ls"],
			});
			harnesses.push(harness);
			expect(
				harness.session
					.getAllTools()
					.map((candidate) => candidate.name)
					.sort(),
			).toEqual(["find", "grep", "ls", "read"]);
			expect(harness.session.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);
		});
	});

	describe("child invocation args", () => {
		it("spawns Explore read-only with allowlisted tools, inherited model/thinking, trust flag, addendum, and -- prompt", async () => {
			const argvFile = join(tempDir, "argv.json");
			const prompt = `record-argv:${argvFile}`;
			const result = await executeAgent(agentParams(prompt, { subagent_type: "Explore" }));
			expect(result.isError).toBeUndefined();
			expect(detailsOf(result).status).toBe("completed");

			const recorded = readRecorded(argvFile);
			const argv = recorded.argv;
			expect(recorded.cwd).toBe(tempDir);
			expect(argv).toContain("--mode");
			expect(argv[argv.indexOf("--mode") + 1]).toBe("json");
			expect(argv).toContain("-p");
			expect(argv).toContain("--no-session");
			expect(argv).toContain("--no-extensions");
			expect(argv).toContain("--no-mcp");
			expect(argv[argv.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
			expect(argv[argv.indexOf("--model") + 1]).toBe("test/dispatch-alias");
			expect(argv[argv.indexOf("--thinking") + 1]).toBe("high");
			expect(argv).toContain("--no-approve");
			expect(argv).not.toContain("--approve");
			const addendumPath = argv[argv.indexOf("--append-system-prompt") + 1];
			expect(addendumPath).toBeTruthy();
			const dashIndex = argv.indexOf("--");
			expect(dashIndex).toBeGreaterThan(0);
			expect(argv.slice(dashIndex + 1)).toEqual([prompt]);
			expect(argv).not.toContain("agent");
			expect(argv[argv.indexOf("--tools") + 1]).not.toMatch(/\b(?:agent|bash|edit|write|powershell)\b/);
		});

		it("defaults to general-purpose with the full allowlist and forwards project trust", async () => {
			const argvFile = join(tempDir, "argv-general.json");
			const result = await executeAgent(agentParams(`record-argv:${argvFile}`), {
				context: createContext(tempDir, { isProjectTrusted: () => true, thinkingLevel: undefined }),
			});
			expect(detailsOf(result).status).toBe("completed");

			const argv = readRecorded(argvFile).argv;
			expect(argv[argv.indexOf("--tools") + 1]).toBe("read,bash,edit,write,grep,find,ls");
			expect(argv[argv.indexOf("--tools") + 1].split(",")).not.toContain("agent");
			expect(argv).toContain("--approve");
			expect(argv).not.toContain("--no-approve");
			expect(argv).not.toContain("--thinking");
		});

		it("resolves a virtual model selection to the last physical model from the session branch", async () => {
			const argvFile = join(tempDir, "argv-virtual.json");
			const virtualCtx = createContext(tempDir, {
				model: { provider: "router", id: "auto", api: VIRTUAL_MODEL_API } as ExtensionToolContext["model"],
				sessionManager: {
					getSessionDir: () => "",
					getBranch: () => [
						{
							type: "message",
							id: "u1",
							parentId: null,
							timestamp: "",
							message: { role: "user", content: "hi", timestamp: 1 },
						},
						{
							type: "message",
							id: "a1",
							parentId: "u1",
							timestamp: "",
							message: {
								role: "assistant",
								api: VIRTUAL_MODEL_API,
								provider: "router",
								model: "auto",
								content: [],
								usage: {},
								timestamp: 2,
							},
						},
						{
							type: "message",
							id: "a2",
							parentId: "a1",
							timestamp: "",
							message: {
								role: "assistant",
								api: "openai-completions",
								provider: "physical",
								model: "real-model",
								thinkingLevel: "low",
								content: [],
								usage: {},
								timestamp: 3,
							},
						},
					],
				} as never,
				modelRegistry: { isStaticModel: () => true } as never,
			});
			const result = await executeAgent(agentParams(`record-argv:${argvFile}`), { context: virtualCtx });
			expect(result.isError).toBeUndefined();
			const argv = readRecorded(argvFile).argv;
			expect(argv[argv.indexOf("--model") + 1]).toBe("physical/real-model");
			expect(argv[argv.indexOf("--thinking") + 1]).toBe("low");
			expect(argv.join(" ")).not.toContain("router/auto");
		});

		it("omits --model when a virtual selection has no physical response yet", async () => {
			const argvFile = join(tempDir, "argv-virtual-default.json");
			const virtualCtx = createContext(tempDir, {
				model: { provider: "router", id: "auto", api: VIRTUAL_MODEL_API } as ExtensionToolContext["model"],
				sessionManager: {
					getSessionDir: () => "",
					getBranch: () => [],
				} as never,
				modelRegistry: { isStaticModel: () => true } as never,
			});
			const result = await executeAgent(agentParams(`record-argv:${argvFile}`), { context: virtualCtx });
			expect(result.isError).toBeUndefined();
			const argv = readRecorded(argvFile).argv;
			expect(argv).not.toContain("--model");
			expect(argv.join(" ")).not.toContain("router/auto");
		});

		it("fails clearly before spawning when the model is only available through an extension provider", async () => {
			const argvFile = join(tempDir, "argv-extension.json");
			const result = await executeAgent(agentParams(`record-argv:${argvFile}`), {
				context: createContext(tempDir, {
					model: { provider: "extension-provider", id: "model-x" } as ExtensionToolContext["model"],
					modelRegistry: { isStaticModel: () => false } as never,
				}),
			});
			expect(result.isError).toBe(true);
			const details = detailsOf(result);
			expect(details.status).toBe("failed");
			expect(details.exitCode).toBeNull();
			const text = resultText(result);
			expect(text).toContain("extension-provider/model-x");
			expect(text).toMatch(/models\.json/);
			expect(text).toMatch(/--no-extensions/);
			expect(existsSync(argvFile)).toBe(false);
		});

		it("passes a leading-dash prompt after -- and pads an @-leading prompt", async () => {
			const dashFile = join(tempDir, "argv-dash.json");
			const dashPrompt = `record-argv:${dashFile}\n- summarize the file`;
			await executeAgent(agentParams(dashPrompt));
			const dashArgv = readRecorded(dashFile).argv;
			expect(dashArgv.at(-1)).toBe(dashPrompt);

			const atFile = join(tempDir, "argv-at.json");
			const atPrompt = `@record-argv-at:${atFile} inspect`;
			const result = await executeAgent(agentParams(atPrompt));
			expect(resultText(result)).toBe("done");
			const atArgv = readRecorded(atFile).argv;
			expect(atArgv.at(-1)).toBe(` ${atPrompt}`);
		});

		it("writes the type-specific addendum for Explore and general-purpose", async () => {
			const exploreFile = join(tempDir, "explore-addendum.md");
			await executeAgent(agentParams(`record-addendum:${exploreFile}`, { subagent_type: "Explore" }));
			const explore = readFileSync(exploreFile, "utf8");
			expect(explore).toContain("You are a subagent launched by Pilaude");
			expect(explore).toContain("read-only Explore subagent");
			expect(explore).toContain("You have only read, grep, find and ls");
			expect(explore).not.toContain("general-purpose subagent");

			const generalFile = join(tempDir, "general-addendum.md");
			await executeAgent(agentParams(`record-addendum:${generalFile}`));
			const general = readFileSync(generalFile, "utf8");
			expect(general).toContain("You are a subagent launched by Pilaude");
			expect(general).toContain("general-purpose subagent");
			expect(general).not.toContain("read-only Explore subagent");
			for (const text of [explore, general]) {
				expect(text).not.toMatch(/Anthropic|Claude Code/);
			}
		});
	});

	describe("results", () => {
		it("returns only the final assistant text and compact details", async () => {
			const result = await executeAgent(agentParams("final-multiple"));
			expect(result.isError).toBeUndefined();
			expect(resultText(result)).toBe("final one\nfinal two");
			expect(resultText(result)).not.toContain("working");
			expect(resultText(result)).not.toContain("tool output");
			expect(resultText(result)).not.toContain("user prompt");
			const details = detailsOf(result);
			expect(details.status).toBe("completed");
			expect(details.agentType).toBe("general-purpose");
			expect(details.turns).toBe(2);
			expect(details.exitCode).toBe(0);
			expect(details.model).toBe("fixture-model");
			expect(details.transcriptPath).toBeUndefined();
			expect(result).not.toHaveProperty("usage");
		});

		it("ignores malformed child events instead of crashing", async () => {
			const result = await executeAgent(agentParams("malformed"));
			expect(result.isError).toBeUndefined();
			const details = detailsOf(result);
			expect(details.status).toBe("completed");
			expect(details.turns).toBe(1);
			expect(details.usage).toMatchObject({ input: 1, output: 2 });
			expect(resultText(result)).toBe("ok");
		});

		it("decodes multi-byte UTF-8 split across stdout chunks", async () => {
			const result = await executeAgent(agentParams("utf8-split"));
			expect(result.isError).toBeUndefined();
			const text = resultText(result);
			expect(text).toBe("héllo 世界 🚀");
			expect(text).not.toContain("\uFFFD");
		});

		it("decodes multi-byte UTF-8 split across stderr chunks", async () => {
			const result = await executeAgent(agentParams("utf8-stderr-error"));
			expect(result.isError).toBe(true);
			expect(detailsOf(result).exitCode).toBe(1);
			const text = resultText(result);
			expect(text).toContain("stderr: 世界 é");
			expect(text).not.toContain("\uFFFD");
		});

		it("truncates large output with a notice", async () => {
			const result = await executeAgent(agentParams("large"));
			const text = resultText(result);
			expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			expect(text.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
			expect(text).toMatch(/truncat/i);
			expect(text).toMatch(/omitted/i);
		});

		it("keeps a truncated result within the byte cap when the transcript path is long", async () => {
			const longDir = join(
				tempDir,
				...Array.from({ length: 12 }, (_, index) => `segment-${index}-${"x".repeat(180)}`),
			);
			const transcriptCtx = createContext(tempDir, {
				sessionManager: { getSessionDir: () => longDir } as never,
			});
			const result = await executeAgent(agentParams("large"), {
				context: transcriptCtx,
				toolCallId: "call-long",
			});
			const text = resultText(result);
			expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			expect(text.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
			expect(text).toMatch(/truncat/i);
			const transcriptPath = detailsOf(result).transcriptPath;
			expect(transcriptPath).toBeTruthy();
			expect(text).toContain(transcriptPath as string);
		});

		it("reports nonzero exit failures with stderr and assistant evidence", async () => {
			const result = await executeAgent(agentParams("error"));
			expect(result.isError).toBe(true);
			const details = detailsOf(result);
			expect(details.status).toBe("failed");
			expect(details.exitCode).toBe(1);
			expect(details.errorMessage).toBe("provider evidence");
			const text = resultText(result);
			expect(text).toContain("provider evidence");
			expect(text).toContain("stderr evidence");
			expect(text).toContain("assistant evidence");
		});

		it("treats a model error on exit code 0 as a failure", async () => {
			const result = await executeAgent(agentParams("model-error"));
			expect(result.isError).toBe(true);
			expect(detailsOf(result).status).toBe("failed");
			expect(detailsOf(result).exitCode).toBe(0);
			expect(resultText(result)).toContain("provider evidence");
		});

		it("treats signal death as a failure with the signal name", async () => {
			const result = await executeAgent(agentParams("signal"));
			expect(result.isError).toBe(true);
			expect(detailsOf(result).status).toBe("failed");
			expect(resultText(result)).toContain("SIGTERM");
		});

		it("reports a spawn failure for a missing working directory", async () => {
			const result = await executeAgent(agentParams("only-any"), {
				context: createContext(join(tempDir, "missing-working-directory")),
			});
			expect(result.isError).toBe(true);
			expect(detailsOf(result).status).toBe("failed");
			expect(resultText(result)).toMatch(/ENOENT|no such file or directory/i);
		});

		it("rejects an unknown subagent_type without spawning", async () => {
			const result = await executeAgent(agentParams("never-runs", { subagent_type: "Plan" }));
			expect(result.isError).toBe(true);
			expect(detailsOf(result).status).toBe("failed");
			const text = resultText(result);
			expect(text).toContain("Explore");
			expect(text).toContain("general-purpose");
			expect(appendUsage).not.toHaveBeenCalled();
		});

		it("returns aborted without spawning when the signal is already aborted", async () => {
			const controller = new AbortController();
			controller.abort();
			const result = await executeAgent(agentParams("never-runs"), { signal: controller.signal });
			expect(result.isError).toBe(true);
			expect(detailsOf(result).status).toBe("aborted");
			expect(resultText(result)).toMatch(/aborted/i);
			expect(appendUsage).not.toHaveBeenCalled();
		});

		it("renders status, turns and usage in the result row", async () => {
			const result = await executeAgent(agentParams("usage"));
			const text = renderResultText(tool, result);
			expect(text).toContain("completed");
			expect(text).toContain("2 turns");
			expect(text).toContain("↑30");
			expect(text).toContain("↓12");
		});
	});

	describe("maxTurns and abort", () => {
		it("stops an Explore child after its 20-turn limit with partial output preserved", async () => {
			const result = await executeAgent(agentParams("max-turns", { subagent_type: "Explore" }));
			expect(result.isError).toBe(true);
			const details = detailsOf(result);
			expect(details.status).toBe("max_turns");
			expect(details.turns).toBe(AGENT_TYPES.Explore.maxTurns);
			expect(details.errorMessage).toContain("20");
			expect(details.errorMessage).toMatch(/max turns/i);
			expect(resultText(result)).toMatch(/step 19/);
		});

		it("keeps the exact turn cap when multiple assistant messages arrive in one chunk", async () => {
			const result = await executeAgent(agentParams("max-turns-burst", { subagent_type: "Explore" }));
			expect(result.isError).toBe(true);
			const details = detailsOf(result);
			expect(details.status).toBe("max_turns");
			expect(details.turns).toBe(AGENT_TYPES.Explore.maxTurns);
			const text = resultText(result);
			expect(text).toContain("step 19");
			expect(text).not.toContain("step 20");
		});

		it.skipIf(process.platform === "win32")("kills descendants in the child process group on abort", async () => {
			const pidFile = join(tempDir, "tree.pid");
			const grandPidFile = join(tempDir, "grandchild.pid");
			const controller = new AbortController();
			const execution = executeAgent(agentParams(`abort-tree:${pidFile}|${grandPidFile}`), {
				signal: controller.signal,
			});
			await waitFor(() => existsSync(pidFile) && existsSync(grandPidFile));
			const childPid = Number(readFileSync(pidFile, "utf8"));
			const grandPid = Number(readFileSync(grandPidFile, "utf8"));
			controller.abort();
			const result = await execution;
			const childGone = await waitForProcessExit(childPid);
			const grandGone = await waitForProcessExit(grandPid);
			if (!grandGone) {
				try {
					process.kill(grandPid, "SIGKILL");
				} catch {
					/* already gone */
				}
			}
			expect(childGone).toBe(true);
			expect(grandGone).toBe(true);
			expect(detailsOf(result).status).toBe("aborted");
		});

		it.skipIf(process.platform === "win32")(
			"escalates to group SIGKILL after the child exits on SIGTERM while a grandchild ignores SIGTERM and holds the pipe",
			async () => {
				const fastTool = createTool({ killGraceMs: 100 }).tool;
				const pidFile = join(tempDir, "sigterm-child.pid");
				const grandPidFile = join(tempDir, "sigterm-grandchild.pid");
				const controller = new AbortController();
				const execution = fastTool.execute(
					"call-1",
					agentParams(`sigterm-child-grandchild-holds-pipe:${pidFile}|${grandPidFile}`) as never,
					controller.signal,
					undefined,
					ctx,
				);
				await waitFor(() => existsSync(pidFile) && existsSync(grandPidFile));
				const childPid = Number(readFileSync(pidFile, "utf8"));
				const grandPid = Number(readFileSync(grandPidFile, "utf8"));
				controller.abort();
				const childGone = await waitForProcessExit(childPid);
				expect(childGone).toBe(true);
				expect(isProcessAlive(grandPid)).toBe(true);
				const grandGone = await waitForProcessExit(grandPid, 3000);
				if (!grandGone) {
					try {
						process.kill(grandPid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}
				const result = await execution;

				expect(grandGone).toBe(true);
				expect(detailsOf(result).status).toBe("aborted");
			},
		);

		it.skipIf(process.platform === "win32")(
			"escalates to group SIGKILL after the child exits on SIGTERM while a non-pipe grandchild ignores SIGTERM",
			async () => {
				const fastTool = createTool({ killGraceMs: 100 }).tool;
				const pidFile = join(tempDir, "sigterm-nopipe-child.pid");
				const grandPidFile = join(tempDir, "sigterm-nopipe-grandchild.pid");
				const controller = new AbortController();
				const execution = fastTool.execute(
					"call-1",
					agentParams(`sigterm-child-grandchild-nopipe:${pidFile}|${grandPidFile}`) as never,
					controller.signal,
					undefined,
					ctx,
				);
				await waitFor(() => existsSync(pidFile) && existsSync(grandPidFile));
				const childPid = Number(readFileSync(pidFile, "utf8"));
				const grandPid = Number(readFileSync(grandPidFile, "utf8"));
				controller.abort();
				const childGone = await waitForProcessExit(childPid);
				expect(childGone).toBe(true);
				const grandGone = await waitForProcessExit(grandPid, 3000);
				if (!grandGone) {
					try {
						process.kill(grandPid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}
				const result = await execution;
				expect(grandGone).toBe(true);
				expect(detailsOf(result).status).toBe("aborted");
			},
		);

		it.skipIf(process.platform === "win32")("registers the detached child so shutdown cleanup kills it", async () => {
			const pidFile = join(tempDir, "tracked-child.pid");
			const execution = executeAgent(agentParams(`track-wait:${pidFile}`));
			await waitFor(() => existsSync(pidFile));
			const pid = Number(readFileSync(pidFile, "utf8"));
			killTrackedDetachedChildren();
			const gone = await waitForProcessExit(pid);
			const result = await execution;

			expect(gone).toBe(true);
			expect(detailsOf(result).status).toBe("failed");
		});

		it("escalates SIGTERM to SIGKILL on abort and preserves partial details", async () => {
			const pidFile = join(tempDir, "ignores-sigterm.pid");
			const controller = new AbortController();
			const execution = tool.execute(
				"call-1",
				agentParams(`ignore-sigterm:${pidFile}`) as never,
				controller.signal,
				undefined,
				ctx,
			);

			await waitFor(() => existsSync(pidFile));
			const pid = Number(readFileSync(pidFile, "utf8"));
			vi.useFakeTimers();
			controller.abort();
			await vi.advanceTimersByTimeAsync(5000);
			vi.useRealTimers();
			const exitedAfterEscalation = await waitForProcessExit(pid);
			if (!exitedAfterEscalation) process.kill(pid, "SIGKILL");
			const result = await execution;

			expect(exitedAfterEscalation).toBe(true);
			expect(result.isError).toBe(true);
			const details = detailsOf(result);
			expect(details.status).toBe("aborted");
			expect(details.turns).toBe(1);
			expect(resultText(result)).toContain("partial");
		});
	});

	describe("concurrency", () => {
		it("caps concurrent children at four and runs the rest when a slot frees", async () => {
			const startFile = join(tempDir, "started.txt");
			const releaseFile = join(tempDir, "release");
			const executions = Array.from({ length: 5 }, (_, index) =>
				executeAgent(agentParams(`tool-wait:${startFile}|${releaseFile}`), { toolCallId: `c${index}` }),
			);

			await waitFor(() => existsSync(startFile) && readFileSync(startFile, "utf8").trim().split("\n").length === 4);
			// Real child processes: give a wrongly admitted fifth process time to announce itself.
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(readFileSync(startFile, "utf8").trim().split("\n")).toHaveLength(4);

			writeFileSync(releaseFile, "release");
			const results = await Promise.all(executions);
			expect(readFileSync(startFile, "utf8").trim().split("\n")).toHaveLength(5);
			expect(results.every((result) => detailsOf(result).status === "completed")).toBe(true);
		});
	});

	describe("transcript and usage", () => {
		it("writes a compact 0600 child transcript under the session dir", async () => {
			const sessionDir = join(tempDir, "sessions");
			const transcriptCtx = createContext(tempDir, {
				sessionManager: { getSessionDir: () => sessionDir },
			} as unknown as ExtensionToolContext);
			const result = await executeAgent(agentParams("final-multiple"), {
				context: transcriptCtx,
				toolCallId: "call/1",
			});
			const details = detailsOf(result);
			const expectedPath = join(sessionDir, "subagents", "agent-call_1.jsonl");
			expect(details.transcriptPath).toBe(expectedPath);
			expect(existsSync(expectedPath)).toBe(true);
			expect(statSync(expectedPath).mode & 0o777).toBe(0o600);
			expect(statSync(join(sessionDir, "subagents")).mode & 0o777).toBe(0o700);
			const lines = readFileSync(expectedPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type: string; message: { role: string } });
			expect(lines.every((line) => line.type === "message_end")).toBe(true);
			expect(lines.map((line) => line.message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
			expect(readFileSync(expectedPath, "utf8")).not.toContain("message_update");
		});

		it("tightens permissions on an existing transcript file and subagents directory", async () => {
			const sessionDir = join(tempDir, "sessions-perm");
			const subagentsDir = join(sessionDir, "subagents");
			mkdirSync(subagentsDir, { recursive: true });
			chmodSync(subagentsDir, 0o755);
			const transcriptFile = join(subagentsDir, "agent-call-perm.jsonl");
			writeFileSync(transcriptFile, "");
			chmodSync(transcriptFile, 0o644);
			const transcriptCtx = createContext(tempDir, {
				sessionManager: { getSessionDir: () => sessionDir } as never,
			});
			const result = await executeAgent(agentParams("final-multiple"), {
				context: transcriptCtx,
				toolCallId: "call-perm",
			});
			expect(detailsOf(result).transcriptPath).toBe(transcriptFile);
			expect(statSync(transcriptFile).mode & 0o777).toBe(0o600);
			expect(statSync(subagentsDir).mode & 0o777).toBe(0o700);
		});

		it("skips transcript writing for an ephemeral session", async () => {
			const result = await executeAgent(agentParams("final-multiple"));
			expect(detailsOf(result).transcriptPath).toBeUndefined();
		});

		it("rolls child usage into pi.appendUsage exactly once and not into result.usage", async () => {
			const result = await executeAgent(agentParams("usage"));
			expect(result).not.toHaveProperty("usage");
			const usage = detailsOf(result).usage;
			expect(usage.input).toBe(30);
			expect(usage.output).toBe(12);
			expect(usage.cacheRead).toBe(5);
			expect(usage.cacheWrite).toBe(5);
			expect(usage.contextTokens).toBe(34);
			expect(usage.cost).toBeCloseTo(0.03);
			expect(appendUsage).toHaveBeenCalledOnce();
			const record = appendUsage.mock.calls[0][0] as {
				kind: string;
				provider: string;
				model: string;
				note: string;
				usage: {
					input: number;
					output: number;
					cacheRead: number;
					cacheWrite: number;
					totalTokens: number;
					cost: { total: number };
				};
			};
			expect(record.kind).toBe("subagent");
			expect(record.provider).toBe("fixture");
			expect(record.model).toBe("fixture-model");
			expect(record.note).toBe("general-purpose");
			expect(record.usage.input).toBe(30);
			expect(record.usage.output).toBe(12);
			expect(record.usage.cacheRead).toBe(5);
			expect(record.usage.cacheWrite).toBe(5);
			expect(record.usage.totalTokens).toBe(52);
			expect(record.usage.cost.total).toBeCloseTo(0.03);
		});

		it("counts child tokens in parent session stats once and attributes them to the child model", async () => {
			const harness = await createHarness({
				extensionFactories: [createAgentExtension({ resolveInvocation: fixtureInvocation })],
				initialActiveToolNames: ["read", "bash", "edit", "write", "agent"],
				modelsJson: STATIC_FAUX_MODELS,
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("agent", agentParams("usage")), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("delegate");

			const toolResult = harness.session.messages.find(
				(message) => message.role === "toolResult" && message.toolName === "agent",
			);
			expect(toolResult?.role).toBe("toolResult");
			if (toolResult?.role === "toolResult") {
				expect(toolResult.isError).toBe(false);
				expect(toolResult.usage).toBeUndefined();
				const toolDetails = toolResult.details as unknown as AgentToolDetails;
				expect(toolDetails.status).toBe("completed");
			}
			const stats = harness.session.getSessionStats();
			// Parent faux turns carry computed usage; child totals must appear once in cache and cost totals.
			expect(stats.tokens.cacheRead).toBe(5);
			expect(stats.tokens.cacheWrite).toBe(5);
			expect(stats.cost).toBeCloseTo(0.03);
			const usageEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "usage");
			expect(usageEntries).toHaveLength(1);
			expect(usageEntries[0]).toMatchObject({
				type: "usage",
				kind: "subagent",
				provider: "fixture",
				model: "fixture-model",
				note: "general-purpose",
				usage: { input: 30, output: 12, cacheRead: 5, cacheWrite: 5 },
			});
			const childBreakdown = getUsageCostBreakdown(harness.sessionManager.getEntries()).find(
				(entry) => entry.key === "fixture/fixture-model",
			);
			expect(childBreakdown).toBeDefined();
			expect(childBreakdown?.tokens).toBe(52);
			expect(childBreakdown?.cost).toBeCloseTo(0.03);
		});

		it("marks a failed child result as an error tool result in the parent session", async () => {
			const harness = await createHarness({
				extensionFactories: [createAgentExtension({ resolveInvocation: fixtureInvocation })],
				initialActiveToolNames: ["read", "bash", "edit", "write", "agent"],
				modelsJson: STATIC_FAUX_MODELS,
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("agent", agentParams("error")), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("delegate");

			const toolResult = harness.session.messages.find(
				(message) => message.role === "toolResult" && message.toolName === "agent",
			);
			expect(toolResult?.role === "toolResult" ? toolResult.isError : false).toBe(true);
			if (toolResult?.role === "toolResult") {
				const toolDetails = toolResult.details as unknown as AgentToolDetails;
				expect(toolDetails.status).toBe("failed");
			}
		});

		it("rejects a real extension-registered parent model before spawning", async () => {
			const harness = await createHarness({
				extensionFactories: [createAgentExtension({ resolveInvocation: fixtureInvocation })],
				initialActiveToolNames: ["read", "bash", "edit", "write", "agent"],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("agent", agentParams("usage")), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("delegate");

			const toolResult = harness.session.messages.find(
				(message) => message.role === "toolResult" && message.toolName === "agent",
			);
			expect(toolResult?.role === "toolResult" ? toolResult.isError : false).toBe(true);
			if (toolResult?.role === "toolResult") {
				const text = toolResult.content
					.filter((part): part is { type: "text"; text: string } => part.type === "text")
					.map((part) => part.text)
					.join("\n");
				expect(text).toContain("faux/faux-1");
				expect(text).toMatch(/models\.json/);
			}
		});
	});
});
