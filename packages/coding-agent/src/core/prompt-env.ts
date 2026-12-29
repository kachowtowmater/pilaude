/**
 * Environment lines appended to the system prompt's `cwd` section.
 * Kept tiny and dependency-free: platform, shell, git branch (when inside a repo),
 * and the process-start date (stable for the life of the session).
 */

import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { basename } from "node:path";

/** Local calendar date, `YYYY-MM-DD`, not UTC (a UTC date can be yesterday or tomorrow locally). */
export function formatLocalDate(date: Date = new Date()): string {
	const year = String(date.getFullYear()).padStart(4, "0");
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/** Captured once at module load so the prompt stays stable across requests. */
const SESSION_DATE = formatLocalDate(new Date());

export interface PromptEnv {
	platform: string;
	shell: string;
	gitBranch?: string;
	date: string;
}

function detectShell(): string {
	let fallback = "";
	try {
		fallback = userInfo().shell ?? "";
	} catch {
		// userInfo can fail in restricted environments; fall through to unknown.
	}
	const shell = process.env.SHELL || process.env.ComSpec || fallback;
	if (!shell) return "unknown";
	return basename(shell).replace(/\.exe$/i, "") || "unknown";
}

function gitOutput(cwd: string, args: string[]): string | undefined {
	try {
		const out = execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			timeout: 800,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

function detectGitBranch(cwd: string): string | undefined {
	if (process.env.PILAUDE_DISABLE_GIT_ENV === "1") return undefined;
	// The branch name, including an unborn branch in a repo with no commits yet.
	return gitOutput(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]) ?? gitOutput(cwd, ["rev-parse", "--short", "HEAD"]);
}

export function getPromptEnv(cwd: string): PromptEnv {
	const gitBranch = detectGitBranch(cwd);
	return {
		platform: process.platform,
		shell: detectShell(),
		...(gitBranch ? { gitBranch } : {}),
		date: SESSION_DATE,
	};
}

/** Lines rendered after the working directory inside `<cwd>`. */
export function formatPromptEnvLines(cwd: string): string[] {
	const env = getPromptEnv(cwd);
	return [
		`Platform: ${env.platform}`,
		`Shell: ${env.shell}`,
		...(env.gitBranch ? [`Git branch: ${env.gitBranch}`] : []),
		`Date: ${env.date}`,
	];
}
