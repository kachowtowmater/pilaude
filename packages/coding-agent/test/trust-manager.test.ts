import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../src/core/trust-manager.ts";

describe("ProjectTrustStore", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `trust-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("stores decisions and inherits from parent directories", () => {
		const store = new ProjectTrustStore(agentDir);
		const parentDir = join(tempDir, "trusted-parent");
		const childDir = join(parentDir, "project");
		mkdirSync(childDir, { recursive: true });

		expect(store.get(childDir)).toBeNull();
		store.set(parentDir, true);
		expect(store.get(childDir)).toBe(true);
		store.set(childDir, false);
		expect(store.get(childDir)).toBe(false);
		store.set(childDir, null);
		expect(store.get(childDir)).toBe(true);
	});

	it("detects trust-requiring project resources", () => {
		const originalHome = process.env.HOME;
		process.env.HOME = tempDir;
		try {
			mkdirSync(join(tempDir, ".pi", "agent"), { recursive: true });
			mkdirSync(join(tempDir, ".agents", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(tempDir)).toBe(false);
			expect(hasTrustRequiringProjectResources(cwd)).toBe(false);

			writeFileSync(join(tempDir, ".pi", "settings.json"), "{}");
			expect(hasTrustRequiringProjectResources(tempDir)).toBe(true);
			rmSync(join(tempDir, ".pi", "settings.json"), { force: true });

			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
			expect(hasTrustRequiringProjectResources(cwd)).toBe(true);

			rmSync(join(cwd, ".pi"), { recursive: true, force: true });
			mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
		} finally {
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
		}
	});

	it("detects project .claude/skills for trust, including ancestors, but ignores the user dir", () => {
		const originalHome = process.env.HOME;
		process.env.HOME = tempDir;
		try {
			mkdirSync(join(tempDir, ".claude", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(cwd)).toBe(false);
			expect(hasTrustRequiringProjectResources(tempDir)).toBe(false);

			mkdirSync(join(cwd, ".claude", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
			rmSync(join(cwd, ".claude"), { recursive: true, force: true });

			const repoDir = join(tempDir, "repo");
			const nestedDir = join(repoDir, "packages", "feature");
			mkdirSync(nestedDir, { recursive: true });
			mkdirSync(join(repoDir, ".claude", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(nestedDir)).toBe(true);
		} finally {
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
		}
	});

	it("stops the skill ancestor walk at the git repo root", () => {
		const originalHome = process.env.HOME;
		process.env.HOME = join(tempDir, "home");
		try {
			const workspaceDir = join(tempDir, "workspace");
			const repoDir = join(workspaceDir, "repo");
			const nestedDir = join(repoDir, "packages", "feature");
			mkdirSync(nestedDir, { recursive: true });
			mkdirSync(join(repoDir, ".git"), { recursive: true });
			mkdirSync(join(workspaceDir, ".claude", "skills"), { recursive: true });
			mkdirSync(join(workspaceDir, ".agents", "skills"), { recursive: true });

			// Skill dirs above the git root are never loaded, so they must not trigger trust.
			expect(hasTrustRequiringProjectResources(nestedDir)).toBe(false);

			mkdirSync(join(repoDir, ".claude", "skills"), { recursive: true });
			expect(hasTrustRequiringProjectResources(nestedDir)).toBe(true);
		} finally {
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
		}
	});

	// Regression test for https://github.com/earendil-works/pi/issues/10488
	it("ignores the user .agents/skills dir when HOME differs only by case on Windows", () => {
		const originalHome = process.env.HOME;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const mixedCaseHome = join(tempDir, "Home");
		const projectDir = join(mixedCaseHome, "project");
		mkdirSync(join(mixedCaseHome, ".agents", "skills"), { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		process.env.HOME = mixedCaseHome.toLowerCase();
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			expect(hasTrustRequiringProjectResources(projectDir)).toBe(false);
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
		}
	});

	// Regression test for https://github.com/earendil-works/pi/issues/10488
	it("matches saved decisions regardless of casing on Windows", () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const projectDir = join(tempDir, "Project-Mixed");
		mkdirSync(projectDir, { recursive: true });
		const store = new ProjectTrustStore(agentDir);
		store.set(projectDir, true);
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			expect(store.get(projectDir.toLowerCase())).toBe(true);
			store.set(projectDir.toLowerCase(), false);
			const saved = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf-8")) as Record<string, boolean>;
			expect(Object.values(saved)).toEqual([false]);
			expect(store.get(projectDir)).toBe(false);
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});
});
