import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import ignore from "ignore";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { isPathWithin, resolvePath } from "../utils/paths.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { createSyntheticSourceInfo, getResourcePathKey, type SourceInfo } from "./source-info.ts";

/** Max name length per spec */
const MAX_NAME_LENGTH = 64;

/** Max description length per spec */
const MAX_DESCRIPTION_LENGTH = 1024;

/** Per-entry listing cap; SKILL.md keeps the full text. */
const MAX_LISTING_DESCRIPTION_LENGTH = 250;
/**
 * Hard cap for the entire rendered skills block (intro, wrapper, entries, omission note).
 * Large corpora pay this once per session and once per spawned child; 4,000 chars (~1k tokens)
 * keeps the default prompt near 10k chars in the worst case while still fitting descriptions
 * for typical single-digit skill sets.
 */
export const MAX_LISTING_TOTAL_LENGTH = 4_000;
const MAX_SKILL_LIST_DESCRIPTION_LENGTH = 160;

const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

type IgnoreMatcher = ReturnType<typeof ignore>;

function toPosixPath(p: string): string {
	return p.split(sep).join("/");
}

function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!")) {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = prefix ? `${prefix}${pattern}` : pattern;
	return negated ? `!${prefixed}` : prefixed;
}

function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
	const relativeDir = relative(rootDir, dir);
	const prefix = relativeDir ? `${toPosixPath(relativeDir)}/` : "";

	for (const filename of IGNORE_FILE_NAMES) {
		const ignorePath = join(dir, filename);
		if (!existsSync(ignorePath)) continue;
		try {
			const content = readFileSync(ignorePath, "utf-8");
			const patterns = content
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length > 0) {
				ig.add(patterns);
			}
		} catch {}
	}
}

export interface SkillFrontmatter {
	name?: string;
	description?: string;
	"disable-model-invocation"?: boolean;
	"user-invocable"?: boolean;
	[key: string]: unknown;
}

export interface Skill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo: SourceInfo;
	disableModelInvocation: boolean;
	userInvocable: boolean;
}

export interface LoadSkillsResult {
	skills: Skill[];
	diagnostics: ResourceDiagnostic[];
}

/**
 * Validate skill name per Agent Skills spec.
 * Returns array of validation error messages (empty if valid).
 */
function validateName(name: string): string[] {
	const errors: string[] = [];

	if (name.length > MAX_NAME_LENGTH) {
		errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
	}

	if (!/^[a-z0-9-]+$/.test(name)) {
		errors.push(`name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)`);
	}

	if (name.startsWith("-") || name.endsWith("-")) {
		errors.push(`name must not start or end with a hyphen`);
	}

	if (name.includes("--")) {
		errors.push(`name must not contain consecutive hyphens`);
	}

	return errors;
}

/**
 * Validate description per Agent Skills spec.
 */
function validateDescription(description: unknown): string[] {
	const errors: string[] = [];

	if (typeof description !== "string" || description.trim() === "") {
		errors.push("description is required");
	} else if (description.length > MAX_DESCRIPTION_LENGTH) {
		errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
	}

	return errors;
}

export interface LoadSkillsFromDirOptions {
	/** Directory to scan for skills */
	dir: string;
	/** Source identifier for these skills */
	source: string;
}

function createSkillSourceInfo(filePath: string, baseDir: string, source: string): SourceInfo {
	switch (source) {
		case "user":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "user",
				baseDir,
			});
		case "project":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "project",
				baseDir,
			});
		case "path":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				baseDir,
			});
		default:
			return createSyntheticSourceInfo(filePath, { source, baseDir });
	}
}

/**
 * Load skills from a directory.
 *
 * Discovery rules:
 * - if a directory contains SKILL.md, treat it as a skill root and do not recurse further
 * - otherwise, load direct .md children in the root
 * - recurse into subdirectories to find SKILL.md
 */
export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
	const { dir, source } = options;
	return loadSkillsFromDirInternal(dir, source, true);
}

function loadSkillsFromDirInternal(
	dir: string,
	source: string,
	includeRootFiles: boolean,
	ignoreMatcher?: IgnoreMatcher,
	rootDir?: string,
): LoadSkillsResult {
	const skills: Skill[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	if (!existsSync(dir)) {
		return { skills, diagnostics };
	}

	const root = rootDir ?? dir;
	const ig = ignoreMatcher ?? ignore();
	addIgnoreRules(ig, dir, root);

	try {
		const entries = readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			if (entry.name !== "SKILL.md") {
				continue;
			}

			const fullPath = join(dir, entry.name);

			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(fullPath).isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			if (!isFile || ig.ignores(relPath)) {
				continue;
			}

			const result = loadSkillFromFile(fullPath, source);
			if (result.skill) {
				skills.push(result.skill);
			}
			diagnostics.push(...result.diagnostics);
			return { skills, diagnostics };
		}

		for (const entry of entries) {
			if (entry.name.startsWith(".")) {
				continue;
			}

			// Skip node_modules to avoid scanning dependencies
			if (entry.name === "node_modules") {
				continue;
			}

			const fullPath = join(dir, entry.name);

			// For symlinks, check if they point to a directory and follow them
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isDirectory = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					// Broken symlink, skip it
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			const ignorePath = isDirectory ? `${relPath}/` : relPath;
			if (ig.ignores(ignorePath)) {
				continue;
			}

			if (isDirectory) {
				const subResult = loadSkillsFromDirInternal(fullPath, source, false, ig, root);
				skills.push(...subResult.skills);
				diagnostics.push(...subResult.diagnostics);
				continue;
			}

			if (!isFile || !includeRootFiles || !entry.name.endsWith(".md")) {
				continue;
			}

			const result = loadSkillFromFile(fullPath, source);
			if (result.skill) {
				skills.push(result.skill);
			}
			diagnostics.push(...result.diagnostics);
		}
	} catch {}

	return { skills, diagnostics };
}

function loadSkillFromFile(
	filePath: string,
	source: string,
): { skill: Skill | null; diagnostics: ResourceDiagnostic[] } {
	const diagnostics: ResourceDiagnostic[] = [];
	const isDeclaredSkill = basename(filePath) === "SKILL.md";

	let rawContent: string;
	try {
		rawContent = readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to read skill file";
		diagnostics.push({ type: "warning", message, path: filePath });
		return { skill: null, diagnostics };
	}

	let frontmatter: SkillFrontmatter;
	try {
		({ frontmatter } = parseFrontmatter<SkillFrontmatter>(rawContent, { repairPlainScalars: true }));
	} catch (error) {
		if (isDeclaredSkill) {
			const message = error instanceof Error ? error.message : "failed to parse skill file";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
		return { skill: null, diagnostics };
	}

	const description = frontmatter.description;
	const hasDescription = typeof description === "string" && description.trim() !== "";
	if (!isDeclaredSkill && !hasDescription) {
		return { skill: null, diagnostics };
	}

	const skillDir = dirname(filePath);
	const parentDirName = basename(skillDir);

	// Validate description
	const descErrors = validateDescription(description);
	for (const error of descErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Use name from frontmatter, or fall back to parent directory name
	const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const name = frontmatterName || parentDirName;

	// Validate name
	const nameErrors = validateName(name);
	for (const error of nameErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Still load the skill even with warnings, unless description is missing or empty.
	if (!hasDescription) {
		return { skill: null, diagnostics };
	}

	return {
		skill: {
			name: copyString(name),
			description: copyString(description),
			filePath,
			baseDir: skillDir,
			sourceInfo: createSkillSourceInfo(filePath, skillDir, source),
			disableModelInvocation: frontmatter["disable-model-invocation"] === true,
			userInvocable: frontmatter["user-invocable"] !== false,
		},
		diagnostics,
	};
}

// V8 keeps long substrings as slices of their parent, so a parsed name or description would keep the
// whole SKILL.md alive for as long as the skill lives (#12649). Slicing a concatenation forces a flat copy.
function copyString(value: string): string {
	return ` ${value}`.slice(1);
}

/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 *
 * `fileReadTool` names the tool that loads skill files; `indirect` names none, for a reader that
 * is reachable only through another tool.
 */
export function formatSkillsForPrompt(skills: Skill[], fileReadTool: "read" | "bash" | "indirect" = "read"): string {
	const visibleSkills = skills.filter((s) => !s.disableModelInvocation);

	if (visibleSkills.length === 0) {
		return "";
	}

	const introLines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		fileReadTool === "read"
			? "When a task matches a skill's description, use the read tool to read its SKILL.md before acting on the task, then follow its instructions. Do not mention a skill without loading it."
			: fileReadTool === "bash"
				? "When a task matches a skill's description, use bash to read its SKILL.md before acting on the task, then follow its instructions. Do not mention a skill without loading it."
				: "When a task matches a skill's description, read its SKILL.md before acting on the task, then follow its instructions. Do not mention a skill without loading it.",
		"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
	];
	const footer = "</available_skills>";
	const openLines = [...introLines, "", "<available_skills>"];
	const baseLength = openLines.join("\n").length + 1 + footer.length;
	const blockCost = (block: string) => 1 + block.length; // newline separator + entry block

	const fullBlocks = visibleSkills.map((skill) => renderSkillEntry(skill, true));
	const compactBlocks = visibleSkills.map((skill) => renderSkillEntry(skill, false));
	const fullCost = fullBlocks.reduce((sum, block) => sum + blockCost(block), 0);
	if (baseLength + fullCost <= MAX_LISTING_TOTAL_LENGTH) {
		return [...openLines, ...fullBlocks, footer].join("\n");
	}

	const compactCosts = compactBlocks.map(blockCost);
	const totalCompactCost = compactCosts.reduce((sum, cost) => sum + cost, 0);
	const blocks: string[] = [];
	let used = baseLength;

	if (baseLength + totalCompactCost <= MAX_LISTING_TOTAL_LENGTH) {
		// Everything fits compact: keep descriptions on leading entries while leaving room for the rest.
		let compactAfter = totalCompactCost;
		let descriptionsAllowed = true;
		for (let i = 0; i < visibleSkills.length; i++) {
			compactAfter -= compactCosts[i];
			const fullLength = blockCost(fullBlocks[i]);
			if (descriptionsAllowed && used + fullLength + compactAfter <= MAX_LISTING_TOTAL_LENGTH) {
				blocks.push(fullBlocks[i]);
				used += fullLength;
			} else {
				descriptionsAllowed = false;
				blocks.push(compactBlocks[i]);
				used += compactCosts[i];
			}
		}
		return [...openLines, ...blocks, footer].join("\n");
	}

	// Progressive fallback: descriptions, then names+locations, then an omission comment. Never unbounded.
	const maxNote = omittedSkillsNote(visibleSkills.length);
	const limit = MAX_LISTING_TOTAL_LENGTH - baseLength - blockCost(maxNote);
	let descriptionsAllowed = true;
	let omittedIndex = visibleSkills.length;
	for (let i = 0; i < visibleSkills.length; i++) {
		if (descriptionsAllowed) {
			const full = fullBlocks[i];
			const fullLength = blockCost(full);
			if (used + fullLength <= limit) {
				blocks.push(full);
				used += fullLength;
				continue;
			}
			descriptionsAllowed = false;
		}
		const compact = compactBlocks[i];
		const compactLength = blockCost(compact);
		if (used + compactLength > limit) {
			omittedIndex = i;
			break;
		}
		blocks.push(compact);
		used += compactLength;
	}

	const omitted = visibleSkills.length - omittedIndex;
	const note = omittedSkillsNote(omitted);
	return [...openLines, ...blocks, ...(omitted > 0 ? [note] : []), footer].join("\n");
}

function omittedSkillsNote(count: number): string {
	return `<!-- ${count} more skill${count === 1 ? "" : "s"} omitted; ask the user to list with /skills -->`;
}

function listingDescription(description: string): string {
	const oneLine = description.replace(/\s+/g, " ").trim();
	if (oneLine.length <= MAX_LISTING_DESCRIPTION_LENGTH) return oneLine;
	return `${oneLine.slice(0, MAX_LISTING_DESCRIPTION_LENGTH - 1)}…`;
}

function renderSkillEntry(skill: Skill, includeDescriptions: boolean): string {
	const lines = ["  <skill>", `    <name>${escapeXml(skill.name)}</name>`];
	if (includeDescriptions) {
		lines.push(`    <description>${escapeXml(listingDescription(skill.description))}</description>`);
	}
	lines.push(`    <location>${escapeXml(skill.filePath)}</location>`, "  </skill>");
	return lines.join("\n");
}

/**
 * `/skill:` parsing splits on the first whitespace, so names containing whitespace can never be invoked.
 * They stay in `/skills` and the model listing but are filtered from command discovery/autocomplete.
 */
export function isValidSkillCommandName(name: string): boolean {
	return name.length > 0 && !/\s/.test(name);
}

/**
 * Render loaded skills as a compact list for the interactive /skills command.
 * `tagFor` supplies the source tag shown next to each name.
 */
export function formatSkillsList(skills: Skill[], tagFor?: (skill: Skill) => string | undefined): string {
	return skills
		.map((skill) => {
			const tag = tagFor?.(skill);
			const flags = [
				skill.disableModelInvocation ? "model-off" : "",
				skill.userInvocable === false ? "user-off" : "",
			]
				.filter(Boolean)
				.join(", ");
			const oneLine = skill.description.replace(/\s+/g, " ").trim();
			const description =
				oneLine.length > MAX_SKILL_LIST_DESCRIPTION_LENGTH
					? `${oneLine.slice(0, MAX_SKILL_LIST_DESCRIPTION_LENGTH - 1)}…`
					: oneLine;
			return `- **${skill.name}**${tag ? ` [${tag}]` : ""}${flags ? ` (${flags})` : ""}: ${description}`;
		})
		.join("\n");
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export interface LoadSkillsOptions {
	/** Working directory for project-local skills. */
	cwd: string;
	/** Agent config directory for global skills. */
	agentDir: string;
	/** Explicit skill paths (files or directories) */
	skillPaths: string[];
	/** Include default skills directories. */
	includeDefaults: boolean;
}

/**
 * Load skills from all configured locations.
 * Returns skills and any validation diagnostics.
 */
export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
	const { agentDir, skillPaths, includeDefaults } = options;

	// Resolve agentDir - if not provided, use default from config
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());

	const skillMap = new Map<string, Skill>();
	const realPathSet = new Set<string>();
	const allDiagnostics: ResourceDiagnostic[] = [];
	const collisionDiagnostics: ResourceDiagnostic[] = [];

	function addSkills(result: LoadSkillsResult) {
		allDiagnostics.push(...result.diagnostics);
		for (const skill of result.skills) {
			// Resolve symlinks to detect duplicate files
			const realPath = getResourcePathKey(skill.filePath);

			// Skip silently if we've already loaded this exact file (via symlink)
			if (realPathSet.has(realPath)) {
				continue;
			}

			const existing = skillMap.get(skill.name);
			if (existing) {
				collisionDiagnostics.push({
					type: "collision",
					message: `name "${skill.name}" collision`,
					path: skill.filePath,
					collision: {
						resourceType: "skill",
						name: skill.name,
						winnerPath: existing.filePath,
						loserPath: skill.filePath,
					},
				});
			} else {
				skillMap.set(skill.name, skill);
				realPathSet.add(realPath);
			}
		}
	}

	if (includeDefaults) {
		addSkills(loadSkillsFromDirInternal(join(resolvedAgentDir, "skills"), "user", true));
		addSkills(loadSkillsFromDirInternal(resolve(resolvedCwd, CONFIG_DIR_NAME, "skills"), "project", true));
	}

	const userSkillsDir = join(resolvedAgentDir, "skills");
	const projectSkillsDir = resolve(resolvedCwd, CONFIG_DIR_NAME, "skills");

	const getSource = (resolvedPath: string): "user" | "project" | "path" => {
		if (!includeDefaults) {
			if (isPathWithin(userSkillsDir, resolvedPath)) return "user";
			if (isPathWithin(projectSkillsDir, resolvedPath)) return "project";
		}
		return "path";
	};

	for (const rawPath of skillPaths) {
		const resolvedPath = resolvePath(rawPath, resolvedCwd, { trim: true });
		if (!existsSync(resolvedPath)) {
			allDiagnostics.push({ type: "warning", message: "skill path does not exist", path: resolvedPath });
			continue;
		}

		try {
			const stats = statSync(resolvedPath);
			const source = getSource(resolvedPath);
			if (stats.isDirectory()) {
				addSkills(loadSkillsFromDirInternal(resolvedPath, source, true));
			} else if (stats.isFile() && resolvedPath.endsWith(".md")) {
				const result = loadSkillFromFile(resolvedPath, source);
				if (result.skill) {
					addSkills({ skills: [result.skill], diagnostics: result.diagnostics });
				} else {
					allDiagnostics.push(...result.diagnostics);
				}
			} else {
				allDiagnostics.push({ type: "warning", message: "skill path is not a markdown file", path: resolvedPath });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read skill path";
			allDiagnostics.push({ type: "warning", message, path: resolvedPath });
		}
	}

	return {
		skills: Array.from(skillMap.values()),
		diagnostics: [...allDiagnostics, ...collisionDiagnostics],
	};
}
