#!/usr/bin/env node
// Pilaude M0 ruler — fork hygiene & no-leak checks. Exit 0 = PASS, 1 = FAIL.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const fails = [];
const ok = [];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

try {
	const anc = execFileSync("git", ["merge-base", "--is-ancestor", "pi-baseline", "HEAD"], { stdio: "ignore" });
	ok.push("HEAD descends from pi-baseline tag");
	void anc;
} catch {
	fails.push("HEAD does not descend from pi-baseline tag");
}

const pushOrigin = git("remote", "get-url", "--push", "origin");
if (/earendil-works\/pi(?:\.git)?\/?$/i.test(pushOrigin) || /github\.com[:/]earendil-works\/pi\b/i.test(pushOrigin)) {
	fails.push("origin push points at the upstream pi repository");
} else {
	ok.push("origin push is not the upstream pi repository");
}
const pushUpstream = git("remote", "get-url", "--push", "upstream");
if (pushUpstream.includes("github.com")) fails.push("upstream push remote points at public GitHub");
else ok.push("upstream push disabled");

// Prompt/agent text plus the skills discovery/trust code and skills doc (all files that could
// reintroduce third-party harness prose). Intentional `.claude` compatibility path strings are
// allowed and stripped before scanning; `Claude Code` and `Anthropic` remain forbidden.
const owned = [
	"packages/coding-agent/src/core/prompt-text.ts",
	"packages/coding-agent/src/core/prompt-env.ts",
	"packages/coding-agent/src/core/system-prompt.ts",
	"packages/coding-agent/src/extensions/agent/index.ts",
	"packages/coding-agent/src/extensions/agent/prompt.ts",
	"packages/coding-agent/src/core/skills.ts",
	"packages/coding-agent/src/core/package-manager.ts",
	"packages/coding-agent/src/core/trust-manager.ts",
	"packages/coding-agent/docs/skills.md",
];
const allowedPathExceptions = /\.claude\b/g;
const forbidden = [/You are Claude Code/i, /\bClaude Code\b/i, /Anthropic/i];
for (const file of owned) {
	const text = readFileSync(file, "utf8").replace(allowedPathExceptions, "");
	for (const re of forbidden) {
		if (re.test(text)) fails.push(`forbidden literal ${re} in ${file}`);
	}
}
if (!fails.some((f) => f.startsWith("forbidden literal"))) ok.push("owned prompt files contain no Anthropic/Claude Code literals");

const tracked = git("ls-files").split("\n");
const secretFiles = tracked.filter((f) => /(^|\/)(\.env|id_rsa|\.netrc|credentials\.json)$/i.test(f));
if (secretFiles.length) fails.push(`credential-like files tracked in fork: ${secretFiles.slice(0, 5).join(", ")}`);
else ok.push("no credential-like files tracked in the fork");

for (const line of ok) console.log(`PASS ${line}`);
for (const line of fails) console.log(`FAIL ${line}`);
process.exit(fails.length ? 1 : 0);
