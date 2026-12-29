# Skills

Skills give Pi specialized instructions and supporting files for a particular kind of work. Pi advertises each available skill by name and description, then loads its full instructions only when the task calls for them.

Use a skill when a workflow needs more context than a prompt template but does not need a new executable integration point. Skills can bundle scripts, references, and assets alongside their instructions.

Pi implements the [Agent Skills specification](https://agentskills.io/specification). Most invalid fields produce warnings rather than stopping startup.

## Create a skill

A skill is a directory containing `SKILL.md`:

```text
pdf-tools/
├── SKILL.md
├── scripts/
│   └── extract.sh
├── references/
│   └── formats.md
└── assets/
    └── template.json
```

Start `SKILL.md` with frontmatter followed by direct instructions:

```markdown
---
name: pdf-tools
description: Extract text and tables from PDF files. Use when reading, converting, or inspecting PDFs.
---

# PDF tools

Read `references/formats.md` before converting a document. Run scripts relative to this skill directory.
```

The description determines when the model considers loading the skill. State both what the skill does and when it applies. Avoid descriptions such as “Helps with PDFs,” which do not provide enough routing information.

Use relative paths from the skill directory when referring to bundled files. Pi tells the model where the skill lives so it can resolve those paths.

## Understand how skills load

At startup, Pi scans configured skill locations and adds each skill’s name, description, and path to the system prompt. It does not add the full instructions.

When a task matches, the model reads `SKILL.md` and follows its instructions. This keeps detailed guidance out of context until it is needed. A model might fail to load a relevant skill, so use `/skill:name` when you need to force it.

The listing caps each description at 250 characters and collapses whitespace. The entire listing block—intro, wrapper, entries, and omission note—has a hard 4,000-character budget. Entries render progressively: descriptions while budget remains, then name and location entries, then an XML comment `<!-- N more skills omitted; ask the user to list with /skills -->` once nothing else fits. Small skill sets keep every description; large corpora never grow the system prompt without bound. With a large corpus the cap prioritizes the leading skills, so most entries may be omitted from the prompt; list them all with `/skills`. Opting into the user `~/.claude/skills/` corpus can push the total prompt to roughly 9–10k characters while the listing block itself stays within 4,000.

Run `/skills` to list loaded skills with their source tags and invocation flags.

Arguments after `/skill:name` are appended to the loaded instructions as a user request:

```text
/skill:pdf-tools extract report.pdf
```

Set `disable-model-invocation: true` in frontmatter when a skill should be available only through its explicit command. Set `user-invocable: false` when a skill should only be invoked by the model, not through `/skill:name`. The `enableSkillCommands` [setting](settings.md) controls whether skill commands appear in interactive command discovery; manually entered `/skill:name` commands still work.

`/skill:name` splits on the first whitespace, so a skill whose name contains whitespace cannot be invoked by command. Such skills remain in `/skills` and the model listing, but are filtered out of `/skill:` autocomplete and command discovery.

<a id="choose-where-it-loads"></a>

## Add it to Pi

Place the skill in your user or project skills directory. Directories containing `SKILL.md` are discovered recursively.

Pi also supports the Agent Skills locations `~/.agents/skills/` and `.agents/skills/`. Project `.agents/skills/` directories are discovered from the working directory through its ancestors, stopping at the repository root when one exists.

Pi also supports the `.claude/skills/` compatibility layout as a lowest-precedence fallback. Project `.claude/skills/` directories walk ancestors the same way `.agents/skills/` does, require project trust, and trigger the project-trust prompt. User `~/.claude/skills/` is opt-in: set `PILAUDE_DISCOVER_USER_CLAUDE_SKILLS=1` to discover it (off by default).

Pi accepts some standalone Markdown skills, but a directory containing `SKILL.md` is the portable form and should be preferred. See [Settings](settings.md#resources) and [Pi Packages](packages.md) for additional locations.

Project skills can instruct the model to run scripts or modify files. Review unfamiliar skills and their supporting files before granting project trust.

## Write portable frontmatter

The Agent Skills specification defines these fields:

| Field | Purpose |
|---|---|
| `name` | Command and display name |
| `description` | Routing description shown to the model |
| `license` | License name or bundled license file |
| `compatibility` | Environment requirements |
| `metadata` | Additional key-value metadata |
| `allowed-tools` | Experimental pre-approved tool list (parsed but ignored by Pi) |
| `disable-model-invocation` | Hide the skill from automatic model selection |
| `user-invocable` | Set `false` to hide the skill from `/skill:` invocation and autocomplete |

Names use lowercase letters, numbers, and hyphens, with no leading, trailing, or consecutive hyphens. They can contain at most 64 characters; descriptions can contain at most 1024.

Pi neither requires nor warns when the declared name differs from the parent directory. Other Agent Skills implementations may enforce that requirement, so matching names remain the portable choice.

Malformed `SKILL.md` files and declared skills without descriptions are not loaded. Skill frontmatter gets one lenient retry: a top-level plain scalar containing `: ` (such as `description: Extract text. Returns: lines.`) is quoted and parsed. Name collisions keep the first discovered skill and produce a warning.

## Validate and share a skill

Run Pi from a location where the skill is discoverable, then inspect the startup diagnostics and `/skill:name` command. Run `/reload` after editing a skill during an active session.

Use a [Pi package](packages.md) to distribute one or more skills through npm or git. Keep environment setup inside the skill and declare any required runtime dependencies in the package.

For examples, see the [Agent Skills specification](https://agentskills.io/specification) and [Pi skills collection](https://github.com/badlogic/pi-skills).
