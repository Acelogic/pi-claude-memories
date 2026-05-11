# pi-claude-memories

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that makes pi aware of Claude Code's memory system (`MEMORY.md`, `CLAUDE.md`).

Read-only: this extension never writes to Claude's memory files. Use Claude Code to update them.

## What it does

On `session_start`, it scans these locations (in priority order) and caches whichever exist:

1. **Project-scoped auto-memory** — `~/.claude/projects/<cwd-encoded>/memory/MEMORY.md`
   (Claude encodes `/Users/you/src/foo` → `-Users-you-src-foo`.)
2. **User-level auto-memory** — `~/.claude/projects/-Users-<you>/memory/MEMORY.md`
3. **Project instructions** — `./CLAUDE.md`, `./.claude/CLAUDE.md`
4. **User instructions** — `~/.claude/CLAUDE.md`

For `MEMORY.md` indices, referenced markdown files in the same folder are also resolved and cached.

## Two modes of use

### 1. Passive index (always on)

On `before_agent_start`, an index of available memory files is appended to pi's system prompt so the LLM knows they exist and can open them with the `read` tool.

### 2. Active injection (trigger phrase)

If your user input contains any of these phrases (case-insensitive):

- `read memories`
- `check memories`
- `load memories`
- `remember memories`
- `use memories`
- `@memories`

…the full cached memory contents are inlined into the prompt as a `<claude-memory>` block before pi sends it to the model. The trigger phrase is stripped from the visible prompt.

## Commands

- `/memories-refresh` — rescan memory locations
- `/memories-list` — show what was discovered and where
- `/memories-show <name>` — print a specific memory file
- `/memories-load` — force-inject all memories on the next turn

## Install

```bash
pi install git:github.com/Acelogic/pi-claude-memories
```

Or add to `~/.pi/agent/settings.json`:

```json
{
  "packages": ["git:github.com/Acelogic/pi-claude-memories"]
}
```

## Update

Pull the latest commit on the default branch:

```bash
pi update git:github.com/Acelogic/pi-claude-memories
```

Or update every installed package at once:

```bash
pi update
```

Reload the running session to pick up the new code:

```text
/reload
```

### Pinning

`pi update` **skips pinned sources**. To pin to a tag (reproducible), install it with the tag suffix:

```bash
pi install git:github.com/Acelogic/pi-claude-memories@v0.1.0
```

To move to a newer tag later, reinstall with the new tag:

```bash
pi install git:github.com/Acelogic/pi-claude-memories@v0.2.0
```

### Inspect / remove

```bash
pi list
pi remove git:github.com/Acelogic/pi-claude-memories
```

## Environment overrides

- `PI_CLAUDE_MEMORIES_DIR` — override Claude config root (default `~/.claude`)
- `PI_CLAUDE_MEMORIES_TRIGGERS` — comma-separated list of trigger phrases (overrides defaults)
- `PI_CLAUDE_MEMORIES_INDEX=false` — disable the passive system-prompt index
- `PI_CLAUDE_MEMORIES_MAX_BYTES=200000` — cap injected content size (default 200 KB)
