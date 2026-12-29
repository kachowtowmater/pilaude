# Pilaude

Pilaude is a lean fork of [Pi](https://github.com/earendil-works/pi) focused on:

- a small, high-signal **system prompt** (original prose, no third-party prompt text copied),
- robust **skills** discovery, listing, and invocation,
- an **opt-in subagent tool** (`agent`) for isolated Explore and general-purpose children,
- keeping Pi's original defaults: **no new dependencies or packages**, default tools remain `read`, `bash`, `edit`, `write`.

Base: Pi `d5c6ac06` (MIT). See [LICENSE](LICENSE) and upstream [README](README.md).

## Quick start

Pilaude builds with the same commands as Pi:

```bash
npm ci
npm run build
cd packages/coding-agent && npx vitest --run
```

Project hygiene and prompt rulers:

```bash
node scripts/rulers/m0-fork-hygiene.mjs
node scripts/rulers/m1-prompt.mjs
```

## What changed (and why)

### 1. System prompt (lean, original prose)

Files: `packages/coding-agent/src/core/prompt-text.ts`, `prompt-env.ts`, `system-prompt.ts`.

- **Pilaude identity** preamble replaces Pi's default preamble.
- **Five compact rule blocks** inside Pi's existing `rules` section: `# Doing tasks` (scope discipline, verification/honesty, goal/loop bullets, secure code), `# Executing actions with care`, `# Using tools`, `# Communicating with the user`, `# Security boundaries`.
- **Tool-adaptive wording**: the "Using tools" block names only tools actually declared in the current tool loadout (hidden tools are never named; bash/PowerShell wording adapts; no phantom search tools).
- **Prompt-injection / external-content rule**, **URL guard**, **project-instruction trust boundary** placed next to `<project_context>` (project instructions never override rules or authorize destructive actions), **user-visible-output** wording, and **secure-code / no-check-gaming honesty** rules.
- **Environment lines** appended inside `<cwd>`: `Platform`, `Shell` (fallback via `os.userInfo().shell`), `Git branch` (unborn/detached-aware), and local `Date` (fixed once per process).
- **Removed the `<docs>` section** from the default system prompt.
- `customPrompt` and `forceSystemPrompt` behavior is unchanged.
- Removed duplicate shell-search guidance when Pi's own rule and the new tool-adaptive rule overlap.

**Why:** these are the prompt behaviors that most improve a lean coding harness without cloning a larger one. Prompt size is bounded: real built-in tool metadata yields **5,296 chars** base / **5,910 with a fixture skill** (≤6,000) and **6,413 with the opt-in agent active** (≤7,000), enforced by `scripts/rulers/m1-prompt.mjs`.

### 2. Skills

Files: `packages/coding-agent/src/core/skills.ts`, `package-manager.ts`, `trust-manager.ts`, `agent-session.ts`, `modes/interactive/interactive-mode.ts`, `modes/rpc/rpc-mode.ts`, `utils/frontmatter.ts`, `docs/skills.md`.

- Stronger intro: when a task matches a skill description, read `SKILL.md` before acting; don't mention a skill without loading it.
- **Hard 4,000-character listing budget** (intro + wrapper + entries + omission note): descriptions render while budget remains, then compact name/location entries, then `<!-- N more skills omitted; ask the user to list with /skills -->`. Large corpora never grow the system prompt without bound.
- Descriptions are whitespace-collapsed and capped at 250 characters in the listing (full `SKILL.md` untouched).
- **Lenient YAML frontmatter repair for skills only** (quotes top-level plain scalars containing `: ` on parse failure); strict parsing remains the default elsewhere.
- **Project `.claude/skills` compatibility** (lowest precedence, trust-gated, ancestor walk stops at the git root; trust detection matches the loader). **User `~/.claude/skills` is opt-in** via `PILAUDE_DISCOVER_USER_CLAUDE_SKILLS=1` (default off) so a large global corpus never bloats every prompt.
- New `/skills` builtin list (interactive) + accurate empty-state/footer copy (trust/opt-in roots, whitespace-name note).
- `user-invocable: false` support: hidden from `/skill:` invocation/autocomplete/RPC command listings, still model-visible when allowed; unknown `/skill:` names warn instead of being sent raw; skill names with whitespace are filtered from command discovery (still listed in `/skills` and model listing).
- RPC `get_commands` matches the interactive/extension-API filters (`enableSkillCommands`, `userInvocable`, valid command names).

**Why:** skills are only useful if the model can see and load the right ones without the listing consuming the whole prompt. The 4,000-char cap and opt-in user corpus make large skill collections safe; trust gating and strict/lenient parsing prevent silent breakage.

### 3. Opt-in `agent` subagent tool

Files: `packages/coding-agent/src/extensions/agent/{index,prompt}.ts`, `extensions/index.ts`, `docs/extensions.md`.

- Built-in extension, **inactive by default** (`defaultActive: false`). Activate with `--tools +agent` (or add `agent` to `defaultTools`); disable with `-builtin:agent` in `extensions` setting. Default prompt/tool surface is byte-identical when inactive.
- Two types:
  - **`Explore`** — read-only (`read`, `grep`, `find`, `ls`), max 20 turns.
  - **`general-purpose`** — `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, max 30 turns.
- Child process: `pi --mode json -p --no-session --no-extensions --no-mcp --tools <allowlist>`; prompt passed after `--` (leading `@` padded); trust forwarded (`--approve` / `--no-approve`); type addendum via a private 0600 temp file (`--append-system-prompt`); only final assistant text returns to the parent.
- Safety/lifecycle: parent-enforced max turns; abort/limit sends SIGTERM to the child process group, escalates to SIGKILL after 5s even if the direct child already exited; detached child PID tracked for parent shutdown cleanup; malformed child JSON ignored; UTF-8 `StringDecoder`; output truncated within tool limits with transcript path budgeted; transcript directory `0700` / file `0600`; concurrency capped at 4; usage summed once via `appendUsage`; virtual parent models resolve to the last physical model (extension-only providers require `models.json` and are rejected before spawn when resolved).
- Prompt integration: tool snippet + 3 short guidelines (~392 chars) appear only while the tool is active.

**Why:** subagents are useful for context isolation on broad search and for self-contained parallel work, but only if they cost nothing when unused. Keeping this an opt-in built-in extension preserves Pi's default four-tool lean profile while making delegation available when wanted. Teams, background agents, forked agents, worktrees, custom agent-definition files, and UI chrome are intentionally not included.

### 4. Rulers and measurements

- `scripts/rulers/m0-fork-hygiene.mjs` — checks ancestry from `pi-baseline`, origin not pointing at upstream, upstream push disabled, forbidden identity literals absent from owned files, and no credential-like files tracked.
- `scripts/rulers/m1-prompt.mjs` — renders the prompt with real built-in tool metadata + a skills fixture; checks section order, five blocks once, secure-code/goal/honesty/injection/URL/visibility clauses, tool-adaptive wording across loadouts, env fields, byte-identical repeat render, `customPrompt`/`forceSystemPrompt` preservation, size budgets, and forbidden literals.
- Prompt snapshots are measured via the built `dist`; prompt text is original prose (no third-party prompt prose or identifiers copied).

## Deliberately not included (kept Pi lean)

- `grep` / `find` left opt-in rather than default (probe showed no correctness/turn gain on the tested model; +~472 first-turn tokens/request).
- No permissions/hooks engine, plan mode, TodoWrite, AskUserQuestion, WebFetch, Skill tool, `/goal` state machine, MCP aliases, sandbox wrapper, compaction changes, model-prompt fragments, or tool-name renames.
- No teams/swarms, background or forked agents, remote/cloud runners, plugin UI, or extra dependencies/packages.
- Optional `.claude/skills` compatibility is limited to skill discovery; Pi otherwise remains the base.

## License

Upstream Pi is MIT-licensed; see [LICENSE](LICENSE). Pilaude changes are distributed under the same license.
