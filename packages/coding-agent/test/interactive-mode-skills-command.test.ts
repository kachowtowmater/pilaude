import { describe, expect, it, vi } from "vitest";
import { createSyntheticSourceInfo, type SourceInfo } from "../src/core/source-info.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

type SkillStub = {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo: SourceInfo;
	disableModelInvocation: boolean;
	userInvocable: boolean;
};

function captureText(child: unknown): string | undefined {
	if (child !== null && typeof child === "object" && "text" in child && typeof child.text === "string") {
		return child.text;
	}
	return undefined;
}

function createSkill(name: string, options?: { userInvocable?: boolean }): SkillStub {
	const filePath = `/skills/${name}/SKILL.md`;
	return {
		name,
		description: `${name} description`,
		filePath,
		baseDir: `/skills/${name}`,
		sourceInfo: createSyntheticSourceInfo(filePath, {
			source: "local",
			scope: "project",
			origin: "top-level",
			baseDir: `/skills/${name}`,
		}),
		disableModelInvocation: false,
		userInvocable: options?.userInvocable ?? true,
	};
}

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => Promise<void> };
	editor: { setText: (text: string) => void };
	session: { resourceLoader: { getSkills: () => { skills: SkillStub[] } } };
	showWarning: (message: string) => void;
	handleSkillsCommand: () => void;
};

type AutocompleteContext = {
	skillCommands: Map<string, string>;
	settingsManager: { getEnableSkillCommands: () => boolean };
	session: {
		promptTemplates: [];
		extensionRunner: { getRegisteredCommands: () => [] };
		resourceLoader: { getSkills: () => { skills: SkillStub[] } };
	};
	sessionManager: { getCwd: () => string };
	fdPath: string | undefined;
	getAutocompleteSourceTag: (sourceInfo: SourceInfo) => string | undefined;
	prefixAutocompleteDescription: (description: string, sourceInfo: SourceInfo) => string;
};

type SkillsCommandContext = {
	session: { resourceLoader: { getSkills: () => { skills: SkillStub[] } } };
	chatContainer: { addChild: (child: unknown) => void };
	getAutocompleteSourceTag: (sourceInfo: SourceInfo) => string | undefined;
	getMarkdownThemeWithSettings: () => unknown;
	ui: { requestRender: () => void };
};

type InteractiveModePrivate = {
	setupEditorSubmitHandler(this: SubmitContext): void;
	handleSkillsCommand(this: SkillsCommandContext): void;
	createBaseAutocompleteProvider(this: AutocompleteContext): {
		getSuggestions(
			lines: string[],
			cursorLine: number,
			cursorCol: number,
			options: { signal: AbortSignal },
		): Promise<{ items: Array<{ value: string }> } | null>;
	};
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(skills: SkillStub[]): SubmitContext {
	return {
		defaultEditor: {},
		editor: { setText: vi.fn() },
		session: { resourceLoader: { getSkills: () => ({ skills }) } },
		showWarning: vi.fn(),
		handleSkillsCommand: vi.fn(),
	};
}

describe("InteractiveMode /skills and /skill:", () => {
	it("dispatches /skills to the skills command handler", async () => {
		const context = createSubmitContext([]);
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("/skills");

		expect(context.handleSkillsCommand).toHaveBeenCalledTimes(1);
		expect(context.editor.setText).toHaveBeenCalledWith("");
	});

	it("warns instead of sending unknown /skill: commands", async () => {
		const context = createSubmitContext([createSkill("visible")]);
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("/skill:nope explain");

		expect(context.showWarning).toHaveBeenCalledWith("Unknown skill: nope. Run /skills to list loaded skills.");
		expect(context.editor.setText).toHaveBeenCalledWith("");
	});

	it("warns instead of sending user-invocable false skill commands", async () => {
		const context = createSubmitContext([createSkill("model-only", { userInvocable: false })]);
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("/skill:model-only");

		expect(context.showWarning).toHaveBeenCalledWith('Skill "model-only" can only be invoked by the model.');
		expect(context.editor.setText).toHaveBeenCalledWith("");
	});

	it("hides user-invocable false and whitespace-named skills from /skill: autocomplete", async () => {
		const context: AutocompleteContext = {
			skillCommands: new Map(),
			settingsManager: { getEnableSkillCommands: () => true },
			session: {
				promptTemplates: [],
				extensionRunner: { getRegisteredCommands: () => [] },
				resourceLoader: {
					getSkills: () => ({
						skills: [
							createSkill("visible"),
							createSkill("model-only", { userInvocable: false }),
							createSkill("two words"),
						],
					}),
				},
			},
			sessionManager: { getCwd: () => "/tmp" },
			fdPath: undefined,
			getAutocompleteSourceTag: () => "p",
			prefixAutocompleteDescription: (description, sourceInfo) =>
				`[${sourceInfo.scope === "project" ? "p" : "u"}] ${description}`,
		};
		const provider = interactiveModePrototype.createBaseAutocompleteProvider.call(context);

		const result = await provider.getSuggestions(["/skill:"], 0, 7, {
			signal: new AbortController().signal,
		});
		const values = result?.items.map((item) => item.value) ?? [];

		expect(values).toContain("skill:visible");
		expect(values).not.toContain("skill:model-only");
		expect(values).not.toContain("skill:two words");
	});

	it("lists .agents and user agents roots in the /skills empty state", () => {
		initTheme("dark");
		const rendered: string[] = [];
		const context: SkillsCommandContext = {
			session: { resourceLoader: { getSkills: () => ({ skills: [] }) } },
			chatContainer: {
				addChild: (child) => {
					const text = captureText(child);
					if (text !== undefined) rendered.push(text);
				},
			},
			getAutocompleteSourceTag: () => undefined,
			getMarkdownThemeWithSettings: () => ({}),
			ui: { requestRender: () => {} },
		};

		interactiveModePrototype.handleSkillsCommand.call(context);

		const body = rendered.join("\n");
		expect(body).toContain(".agents/skills/<name>/");
		expect(body).toContain("~/.agents/skills/<name>/");
		expect(body).toContain(".claude/skills/<name>/");
		expect(body).toContain("project roots require trust");
		expect(body).toContain("PILAUDE_DISCOVER_USER_CLAUDE_SKILLS=1");
	});

	it("keeps whitespace-named skills visible in /skills", () => {
		initTheme("dark");
		const rendered: string[] = [];
		const context: SkillsCommandContext = {
			session: {
				resourceLoader: {
					getSkills: () => ({ skills: [createSkill("visible"), createSkill("two words")] }),
				},
			},
			chatContainer: {
				addChild: (child) => {
					const text = captureText(child);
					if (text !== undefined) rendered.push(text);
				},
			},
			getAutocompleteSourceTag: () => "p",
			getMarkdownThemeWithSettings: () => ({}),
			ui: { requestRender: () => {} },
		};

		interactiveModePrototype.handleSkillsCommand.call(context);

		const body = rendered.join("\n");
		expect(body).toContain("**visible**");
		expect(body).toContain("**two words**");
		expect(body).toContain("model-listed only");
	});
});
