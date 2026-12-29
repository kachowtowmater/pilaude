import { homedir } from "os";
import { join, resolve } from "path";
import { describe, expect, it } from "vitest";
import type { ResourceDiagnostic } from "../src/core/diagnostics.ts";
import {
	formatSkillsForPrompt,
	formatSkillsList,
	isValidSkillCommandName,
	loadSkills,
	loadSkillsFromDir,
	MAX_LISTING_TOTAL_LENGTH,
	type Skill,
} from "../src/core/skills.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";

const fixturesDir = resolve(__dirname, "fixtures/skills");
const collisionFixturesDir = resolve(__dirname, "fixtures/skills-collision");

function createTestSkill(options: {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	disableModelInvocation?: boolean;
	userInvocable?: boolean;
	source?: string;
}): Skill {
	return {
		name: options.name,
		description: options.description,
		filePath: options.filePath,
		baseDir: options.baseDir,
		sourceInfo: createSyntheticSourceInfo(options.filePath, { source: options.source ?? "test" }),
		disableModelInvocation: options.disableModelInvocation ?? false,
		userInvocable: options.userInvocable ?? true,
	};
}

describe("skills", () => {
	describe("loadSkillsFromDir", () => {
		it("should load a valid skill", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("valid-skill");
			expect(skills[0].description).toBe("A valid skill for testing purposes.");
			expect(skills[0].sourceInfo.source).toBe("test");
			expect(diagnostics).toHaveLength(0);
		});

		it("should allow names that don't match parent directory", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "name-mismatch"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("different-name");
			expect(
				diagnostics.some((d: ResourceDiagnostic) => d.message.includes("does not match parent directory")),
			).toBe(false);
		});

		it("should warn when name contains invalid characters", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "invalid-name-chars"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("invalid characters"))).toBe(true);
		});

		it("should warn when name exceeds 64 characters", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "long-name"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("exceeds 64 characters"))).toBe(true);
		});

		it("should warn and skip skill when description is missing", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "missing-description"),
				source: "test",
			});

			expect(skills).toHaveLength(0);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("description is required"))).toBe(true);
		});

		it("should ignore unknown frontmatter fields", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "unknown-field"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(diagnostics).toHaveLength(0);
		});

		it("should load nested skills recursively", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "nested"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("child-skill");
			expect(diagnostics).toHaveLength(0);
		});

		it("should prefer a directory's root SKILL.md over nested SKILL.md files", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "root-skill-preferred"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("root-skill-preferred");
			expect(skills[0].description).toBe("Root skill should win.");
			expect(diagnostics).toHaveLength(0);
		});

		it("should skip files without frontmatter", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "no-frontmatter"),
				source: "test",
			});

			// no-frontmatter has no description, so it should be skipped
			expect(skills).toHaveLength(0);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("description is required"))).toBe(true);
		});

		it("should warn and skip skill when YAML frontmatter is invalid", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "invalid-yaml"),
				source: "test",
			});

			expect(skills).toHaveLength(0);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("at line"))).toBe(true);
		});

		it("should repair unquoted colon-space scalar descriptions", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "plain-scalar-colon"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].description).toBe("Text. Returns: API types for integration work.");
			expect(diagnostics).toHaveLength(0);
		});

		it("should preserve multiline descriptions from YAML", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "multiline-description"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].description).toContain("\n");
			expect(skills[0].description).toContain("This is a multiline description.");
			expect(diagnostics).toHaveLength(0);
		});

		it("should warn when name contains consecutive hyphens", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "consecutive-hyphens"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("consecutive hyphens"))).toBe(true);
		});

		it("should load all skills from fixture directory", () => {
			const { skills } = loadSkillsFromDir({
				dir: fixturesDir,
				source: "test",
			});

			// Should load all skills that have descriptions (even with warnings)
			// valid-skill, name-mismatch, invalid-name-chars, long-name, unknown-field, nested/child-skill, consecutive-hyphens
			// NOT: missing-description, no-frontmatter (both missing descriptions)
			expect(skills.length).toBeGreaterThanOrEqual(6);
		});

		it("should return empty for non-existent directory", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: "/non/existent/path",
				source: "test",
			});

			expect(skills).toHaveLength(0);
			expect(diagnostics).toHaveLength(0);
		});

		it("should use parent directory name when name not in frontmatter", () => {
			// The no-frontmatter fixture has no name in frontmatter, so it should use "no-frontmatter"
			// But it also has no description, so it won't load
			// Let's test with a valid skill that relies on directory name
			const { skills } = loadSkillsFromDir({
				dir: join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("valid-skill");
		});

		it("should parse disable-model-invocation frontmatter field", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "disable-model-invocation"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("disable-model-invocation");
			expect(skills[0].disableModelInvocation).toBe(true);
			// Should not warn about unknown field
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("unknown frontmatter field"))).toBe(
				false,
			);
		});

		it("should default disableModelInvocation to false when not specified", () => {
			const { skills } = loadSkillsFromDir({
				dir: join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].disableModelInvocation).toBe(false);
		});

		it("should parse user-invocable frontmatter field", () => {
			const { skills, diagnostics } = loadSkillsFromDir({
				dir: join(fixturesDir, "user-invocable-false"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].userInvocable).toBe(false);
			expect(diagnostics).toHaveLength(0);
		});

		it("should default userInvocable to true when not specified", () => {
			const { skills } = loadSkillsFromDir({
				dir: join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(1);
			expect(skills[0].userInvocable).toBe(true);
		});
	});

	describe("formatSkillsForPrompt", () => {
		it("should return empty string for no skills", () => {
			const result = formatSkillsForPrompt([]);
			expect(result).toBe("");
		});

		it("should format skills as XML", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "test-skill",
					description: "A test skill.",
					filePath: "/path/to/skill/SKILL.md",
					baseDir: "/path/to/skill",
				}),
			];

			const result = formatSkillsForPrompt(skills);

			expect(result).toContain("<available_skills>");
			expect(result).toContain("</available_skills>");
			expect(result).toContain("<skill>");
			expect(result).toContain("<name>test-skill</name>");
			expect(result).toContain("<description>A test skill.</description>");
			expect(result).toContain("<location>/path/to/skill/SKILL.md</location>");
		});

		it("should include intro text before XML", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "test-skill",
					description: "A test skill.",
					filePath: "/path/to/skill/SKILL.md",
					baseDir: "/path/to/skill",
				}),
			];

			const result = formatSkillsForPrompt(skills);
			const xmlStart = result.indexOf("<available_skills>");
			const introText = result.substring(0, xmlStart);

			expect(introText).toContain("The following skills provide specialized instructions");
			expect(introText).toContain(
				"When a task matches a skill's description, use the read tool to read its SKILL.md before acting on the task, then follow its instructions. Do not mention a skill without loading it.",
			);
			expect(introText).not.toContain("Use the read tool to load a skill's file");
		});

		it("should collapse whitespace and cap descriptions in the listing", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "short",
					description: "Line one\n  line two\tthree",
					filePath: "/path/short/SKILL.md",
					baseDir: "/path/short",
				}),
				createTestSkill({
					name: "long",
					description: `First line\n  second\tline ${"x".repeat(300)}`,
					filePath: "/path/long/SKILL.md",
					baseDir: "/path/long",
				}),
			];

			const result = formatSkillsForPrompt(skills);

			expect(result).toContain("<description>Line one line two three</description>");
			const longDescription = result.match(/<name>long<\/name>\s*<description>([\s\S]*?)<\/description>/)?.[1] ?? "";
			expect(longDescription.length).toBe(250);
			expect(longDescription.endsWith("…")).toBe(true);
			expect(longDescription.startsWith("First line second line")).toBe(true);
			expect(longDescription).not.toContain("\n");
		});

		it("should keep descriptions for small skill sets within the budget", () => {
			const one = formatSkillsForPrompt([
				createTestSkill({
					name: "only",
					description: "Only skill.",
					filePath: "/path/only/SKILL.md",
					baseDir: "/path/only",
				}),
			]);
			expect(one.length).toBeLessThanOrEqual(MAX_LISTING_TOTAL_LENGTH);
			expect(one).toContain("<description>Only skill.</description>");
			expect((one.match(/<skill>/g) || []).length).toBe(1);

			const twenty: Skill[] = Array.from({ length: 20 }, (_, index) =>
				createTestSkill({
					name: `skill-${index}`,
					description: `Skill number ${index}.`,
					filePath: `/path/${index}/SKILL.md`,
					baseDir: `/path/${index}`,
				}),
			);
			const twentyResult = formatSkillsForPrompt(twenty);
			expect(twentyResult.length).toBeLessThanOrEqual(MAX_LISTING_TOTAL_LENGTH);
			expect((twentyResult.match(/<description>/g) || []).length).toBe(20);
			expect((twentyResult.match(/<skill>/g) || []).length).toBe(20);
			expect(twentyResult).not.toContain("omitted");
		});

		it("should progressively compact and omit skills at the hard budget", () => {
			const skills: Skill[] = Array.from({ length: 60 }, (_, index) =>
				createTestSkill({
					name: `skill-${index}`,
					description: `Skill ${index} ${"y".repeat(300)}`,
					filePath: `/path/${index}/SKILL.md`,
					baseDir: `/path/${index}`,
				}),
			);

			const result = formatSkillsForPrompt(skills);

			expect(result.length).toBeLessThanOrEqual(MAX_LISTING_TOTAL_LENGTH);
			expect(result).toContain("<available_skills>");
			expect(result).toContain("</available_skills>");
			const renderedNames = [...result.matchAll(/<name>([^<]+)<\/name>/g)].map((match) => match[1]);
			const omittedMatch = result.match(/<!-- (\d+) more skills omitted; ask the user to list with \/skills -->/);
			expect(omittedMatch).not.toBeNull();
			const omittedCount = Number(omittedMatch?.[1]);
			expect(renderedNames.length + omittedCount).toBe(60);
			expect(omittedCount).toBeGreaterThan(0);
			expect(renderedNames.length).toBeGreaterThan(0);
			const descriptionCount = (result.match(/<description>/g) || []).length;
			expect(descriptionCount).toBeGreaterThan(0);
			expect(descriptionCount).toBeLessThan(renderedNames.length);
			for (const name of renderedNames) {
				const index = Number(name.replace("skill-", ""));
				expect(result).toContain(`<location>/path/${index}/SKILL.md</location>`);
			}
			expect((result.match(/<skill>/g) || []).length).toBe((result.match(/<\/skill>/g) || []).length);
		});

		it("should hard-cap a 183-skill corpus and report the omitted remainder", () => {
			const skills: Skill[] = Array.from({ length: 183 }, (_, index) =>
				createTestSkill({
					name: `corpus-skill-${index}`,
					description: `Corpus skill ${index} ${"z".repeat(200)}`,
					filePath: `/home/user/.claude/skills/corpus-skill-${index}/SKILL.md`,
					baseDir: `/home/user/.claude/skills/corpus-skill-${index}`,
				}),
			);

			const result = formatSkillsForPrompt(skills);

			expect(result.length).toBeLessThanOrEqual(MAX_LISTING_TOTAL_LENGTH);
			const renderedCount = (result.match(/<skill>/g) || []).length;
			const omittedMatch = result.match(/<!-- (\d+) more skills omitted; ask the user to list with \/skills -->/);
			expect(omittedMatch).not.toBeNull();
			expect(renderedCount + Number(omittedMatch?.[1])).toBe(183);
			expect(renderedCount).toBeGreaterThan(0);
			expect((result.match(/<\/skill>/g) || []).length).toBe(renderedCount);
			expect(result.indexOf("</available_skills>")).toBeGreaterThan(result.indexOf("<available_skills>"));
		});

		it("should omit a single oversized entry rather than exceed the budget", () => {
			const result = formatSkillsForPrompt([
				createTestSkill({
					name: "huge",
					description: "Huge path.",
					filePath: `/${"x".repeat(MAX_LISTING_TOTAL_LENGTH)}/SKILL.md`,
					baseDir: "/huge",
				}),
			]);

			expect(result.length).toBeLessThanOrEqual(MAX_LISTING_TOTAL_LENGTH);
			expect(result).not.toContain("<name>huge</name>");
			expect(result).toContain("<!-- 1 more skill omitted; ask the user to list with /skills -->");
			expect(result).toContain("</available_skills>");
		});

		it("should render the /skills list with flags and truncated descriptions", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "visible",
					description: "Visible skill\nwith whitespace",
					filePath: "/path/visible/SKILL.md",
					baseDir: "/path/visible",
				}),
				createTestSkill({
					name: "hidden",
					description: `Hidden skill ${"z".repeat(300)}`,
					filePath: "/path/hidden/SKILL.md",
					baseDir: "/path/hidden",
					disableModelInvocation: true,
					userInvocable: false,
				}),
			];

			const lines = formatSkillsList(skills, (skill) => (skill.name === "visible" ? "u" : "p")).split("\n");

			expect(lines[0]).toBe("- **visible** [u]: Visible skill with whitespace");
			expect(lines[1]).toMatch(/^- \*\*hidden\*\* \[p\] \(model-off, user-off\): Hidden skill z+…$/);
		});

		it("should expose /skills in the builtin slash command list", () => {
			expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "skills")).toBe(true);
		});

		it("should escape XML special characters", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "test-skill",
					description: 'A skill with <special> & "characters".',
					filePath: "/path/to/skill/SKILL.md",
					baseDir: "/path/to/skill",
				}),
			];

			const result = formatSkillsForPrompt(skills);

			expect(result).toContain("&lt;special&gt;");
			expect(result).toContain("&amp;");
			expect(result).toContain("&quot;characters&quot;");
		});

		it("should format multiple skills", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "skill-one",
					description: "First skill.",
					filePath: "/path/one/SKILL.md",
					baseDir: "/path/one",
				}),
				createTestSkill({
					name: "skill-two",
					description: "Second skill.",
					filePath: "/path/two/SKILL.md",
					baseDir: "/path/two",
				}),
			];

			const result = formatSkillsForPrompt(skills);

			expect(result).toContain("<name>skill-one</name>");
			expect(result).toContain("<name>skill-two</name>");
			expect((result.match(/<skill>/g) || []).length).toBe(2);
		});

		it("should exclude skills with disableModelInvocation from prompt", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "visible-skill",
					description: "A visible skill.",
					filePath: "/path/visible/SKILL.md",
					baseDir: "/path/visible",
				}),
				createTestSkill({
					name: "hidden-skill",
					description: "A hidden skill.",
					filePath: "/path/hidden/SKILL.md",
					baseDir: "/path/hidden",
					disableModelInvocation: true,
				}),
			];

			const result = formatSkillsForPrompt(skills);

			expect(result).toContain("<name>visible-skill</name>");
			expect(result).not.toContain("<name>hidden-skill</name>");
			expect((result.match(/<skill>/g) || []).length).toBe(1);
		});

		it("should return empty string when all skills have disableModelInvocation", () => {
			const skills: Skill[] = [
				createTestSkill({
					name: "hidden-skill",
					description: "A hidden skill.",
					filePath: "/path/hidden/SKILL.md",
					baseDir: "/path/hidden",
					disableModelInvocation: true,
				}),
			];

			const result = formatSkillsForPrompt(skills);
			expect(result).toBe("");
		});
	});

	describe("isValidSkillCommandName", () => {
		it("accepts command-safe names and rejects whitespace", () => {
			expect(isValidSkillCommandName("pdf-tools")).toBe(true);
			expect(isValidSkillCommandName("Skill_2")).toBe(true);
			expect(isValidSkillCommandName("Prompt Engineering Techniques (2026)")).toBe(false);
			expect(isValidSkillCommandName("two\twords")).toBe(false);
			expect(isValidSkillCommandName("two\nwords")).toBe(false);
			expect(isValidSkillCommandName("")).toBe(false);
		});
	});

	describe("loadSkills with options", () => {
		const emptyAgentDir = resolve(__dirname, "fixtures/empty-agent");
		const emptyCwd = resolve(__dirname, "fixtures/empty-cwd");

		it("should load from explicit skillPaths", () => {
			const { skills, diagnostics } = loadSkills({
				agentDir: emptyAgentDir,
				cwd: emptyCwd,
				skillPaths: [join(fixturesDir, "valid-skill")],
				includeDefaults: true,
			});
			expect(skills).toHaveLength(1);
			expect(skills[0].sourceInfo.scope).toBe("temporary");
			expect(diagnostics).toHaveLength(0);
		});

		it("should warn when skill path does not exist", () => {
			const { skills, diagnostics } = loadSkills({
				agentDir: emptyAgentDir,
				cwd: emptyCwd,
				skillPaths: ["/non/existent/path"],
				includeDefaults: true,
			});
			expect(skills).toHaveLength(0);
			expect(diagnostics.some((d: ResourceDiagnostic) => d.message.includes("does not exist"))).toBe(true);
		});

		it("should expand ~ in skillPaths", () => {
			const homeSkillsDir = join(homedir(), ".pi/agent/skills");
			const { skills: withTilde } = loadSkills({
				agentDir: emptyAgentDir,
				cwd: emptyCwd,
				skillPaths: ["~/.pi/agent/skills"],
				includeDefaults: true,
			});
			const { skills: withoutTilde } = loadSkills({
				agentDir: emptyAgentDir,
				cwd: emptyCwd,
				skillPaths: [homeSkillsDir],
				includeDefaults: true,
			});
			expect(withTilde.length).toBe(withoutTilde.length);
		});
	});

	describe("collision handling", () => {
		it("should detect name collisions and keep first skill", () => {
			// Load from first directory
			const first = loadSkillsFromDir({
				dir: join(collisionFixturesDir, "first"),
				source: "first",
			});

			const second = loadSkillsFromDir({
				dir: join(collisionFixturesDir, "second"),
				source: "second",
			});

			// Simulate the collision behavior from loadSkills()
			const skillMap = new Map<string, Skill>();
			const collisionWarnings: Array<{ skillPath: string; message: string }> = [];

			for (const skill of first.skills) {
				skillMap.set(skill.name, skill);
			}

			for (const skill of second.skills) {
				const existing = skillMap.get(skill.name);
				if (existing) {
					collisionWarnings.push({
						skillPath: skill.filePath,
						message: `name collision: "${skill.name}" already loaded from ${existing.filePath}`,
					});
				} else {
					skillMap.set(skill.name, skill);
				}
			}

			expect(skillMap.size).toBe(1);
			expect(skillMap.get("calendar")?.sourceInfo.source).toBe("first");
			expect(collisionWarnings).toHaveLength(1);
			expect(collisionWarnings[0].message).toContain("name collision");
		});
	});
});
