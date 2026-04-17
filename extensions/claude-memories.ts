import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";

const STATUS_ID = "claude-memories";
const DEFAULT_TRIGGERS = [
	"read memories",
	"check memories",
	"load memories",
	"remember memories",
	"use memories",
	"@memories",
];
const DEFAULT_MAX_BYTES = 200_000;

type MemorySource = {
	id: string;
	label: string;
	path: string;
	content: string;
	kind: "memory-index" | "memory-file" | "claude-md";
	scope: "project" | "user";
};

let cached: MemorySource[] = [];
let forceInjectNext = false;

function claudeRoot(): string {
	const override = process.env.PI_CLAUDE_MEMORIES_DIR?.trim();
	return override || path.join(os.homedir(), ".claude");
}

function encodeCwd(cwd: string): string {
	return cwd.replace(/\//g, "-");
}

function userProjectSlug(): string {
	return encodeCwd(os.homedir());
}

function maxBytes(): number {
	const raw = process.env.PI_CLAUDE_MEMORIES_MAX_BYTES?.trim();
	if (!raw) return DEFAULT_MAX_BYTES;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
}

function triggers(): string[] {
	const raw = process.env.PI_CLAUDE_MEMORIES_TRIGGERS?.trim();
	if (!raw) return DEFAULT_TRIGGERS;
	return raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

function indexEnabled(): boolean {
	const raw = process.env.PI_CLAUDE_MEMORIES_INDEX?.trim().toLowerCase();
	if (!raw) return true;
	return !["0", "false", "no", "off"].includes(raw);
}

function isAncestorOf(dir: string, descendant: string): boolean {
	const a = path.resolve(dir);
	const b = path.resolve(descendant);
	if (a === b) return true;
	const withSep = a.endsWith(path.sep) ? a : a + path.sep;
	return b.startsWith(withSep);
}

function safeRead(p: string): string | null {
	try {
		const stat = fs.statSync(p);
		if (!stat.isFile()) return null;
		return fs.readFileSync(p, "utf8");
	} catch {
		return null;
	}
}

function collectReferenced(memoryDir: string, indexContent: string): MemorySource[] {
	const results: MemorySource[] = [];
	const seen = new Set<string>();
	const linkRegex = /\[[^\]]+\]\(([^)]+\.md)\)/g;
	const bareRegex = /(?:^|\s)([\w.-]+\.md)\b/g;

	const candidates = new Set<string>();
	for (const m of indexContent.matchAll(linkRegex)) {
		if (m[1] && !m[1].startsWith("http")) candidates.add(m[1]);
	}
	for (const m of indexContent.matchAll(bareRegex)) {
		if (m[1] && m[1].toLowerCase() !== "memory.md") candidates.add(m[1]);
	}

	for (const rel of candidates) {
		const abs = path.resolve(memoryDir, rel);
		if (seen.has(abs)) continue;
		if (!abs.startsWith(memoryDir + path.sep)) continue;
		const content = safeRead(abs);
		if (content == null) continue;
		seen.add(abs);
		results.push({
			id: rel,
			label: rel,
			path: abs,
			content,
			kind: "memory-file",
			scope: "user",
		});
	}

	return results;
}

function scan(cwd: string): MemorySource[] {
	const found: MemorySource[] = [];
	const root = claudeRoot();

	const projectMemoryDir = path.join(root, "projects", encodeCwd(cwd), "memory");
	const projectMemoryIndex = path.join(projectMemoryDir, "MEMORY.md");
	const projectIndexContent = safeRead(projectMemoryIndex);
	if (projectIndexContent != null) {
		found.push({
			id: "project/MEMORY.md",
			label: `project memory index (${projectMemoryIndex})`,
			path: projectMemoryIndex,
			content: projectIndexContent,
			kind: "memory-index",
			scope: "project",
		});
		for (const ref of collectReferenced(projectMemoryDir, projectIndexContent)) {
			found.push({ ...ref, id: `project/${ref.id}`, scope: "project" });
		}
	}

	const userSlug = userProjectSlug();
	const projectSlug = encodeCwd(cwd);
	if (userSlug !== projectSlug) {
		const userMemoryDir = path.join(root, "projects", userSlug, "memory");
		const userMemoryIndex = path.join(userMemoryDir, "MEMORY.md");
		const userIndexContent = safeRead(userMemoryIndex);
		if (userIndexContent != null) {
			found.push({
				id: "user/MEMORY.md",
				label: `user memory index (${userMemoryIndex})`,
				path: userMemoryIndex,
				content: userIndexContent,
				kind: "memory-index",
				scope: "user",
			});
			for (const ref of collectReferenced(userMemoryDir, userIndexContent)) {
				found.push({ ...ref, id: `user/${ref.id}`, scope: "user" });
			}
		}
	}

	// pi's DefaultResourceLoader already walks cwd→root for CLAUDE.md/AGENTS.md
	// and checks ~/.pi/agent/CLAUDE.md. We must only load files pi misses to avoid
	// double-injecting content into the system prompt.
	// Paths pi covers (skip): cwd/CLAUDE.md, and any ancestor dir's CLAUDE.md.
	// Paths pi does NOT cover (load): cwd/.claude/CLAUDE.md (nested subdir), and
	// ~/.claude/CLAUDE.md when it is not an ancestor of cwd.
	const claudeMdCandidates: Array<{ abs: string; label: string; scope: "project" | "user" }> = [
		{ abs: path.join(cwd, ".claude", "CLAUDE.md"), label: "./.claude/CLAUDE.md", scope: "project" },
	];
	if (!isAncestorOf(root, cwd)) {
		claudeMdCandidates.push({
			abs: path.join(root, "CLAUDE.md"),
			label: "~/.claude/CLAUDE.md",
			scope: "user",
		});
	}
	const seenPaths = new Set(found.map((s) => s.path));
	for (const cand of claudeMdCandidates) {
		const resolved = path.resolve(cand.abs);
		if (seenPaths.has(resolved)) continue;
		const content = safeRead(resolved);
		if (content == null) continue;
		seenPaths.add(resolved);
		found.push({
			id: cand.label,
			label: cand.label,
			path: resolved,
			content,
			kind: "claude-md",
			scope: cand.scope,
		});
	}

	return found;
}

function buildIndexBlock(sources: MemorySource[]): string {
	if (sources.length === 0) return "";
	const lines = sources.map((s) => `- ${s.id} — ${s.path}`);
	return `

## Claude Memories (read-only, available via read tool)

The following Claude Code memory and instruction files exist and can be opened with the read tool when their content is relevant. CLAUDE.md / AGENTS.md files along cwd's ancestor chain are omitted here because pi already auto-loads them.

${lines.join("\n")}
`;
}

function buildInjectionBlock(sources: MemorySource[]): string {
	if (sources.length === 0) {
		return "<claude-memory>(no Claude memory files found)</claude-memory>";
	}
	const budget = maxBytes();
	const parts: string[] = [];
	let used = 0;
	for (const s of sources) {
		const header = `--- ${s.id} (${s.path}) ---\n`;
		const remaining = budget - used - header.length;
		if (remaining <= 200) {
			parts.push(`${header}[truncated: size budget exhausted]`);
			break;
		}
		const body =
			s.content.length > remaining ? `${s.content.slice(0, remaining)}\n[truncated]` : s.content;
		parts.push(header + body);
		used += header.length + body.length;
	}
	return `<claude-memory>\n${parts.join("\n\n")}\n</claude-memory>`;
}

function matchTrigger(text: string): { matched: boolean; stripped: string } {
	const lower = text.toLowerCase();
	for (const phrase of triggers()) {
		const idx = lower.indexOf(phrase);
		if (idx !== -1) {
			const stripped = (text.slice(0, idx) + text.slice(idx + phrase.length)).trim();
			return { matched: true, stripped };
		}
	}
	return { matched: false, stripped: text };
}

function setStatus(ctx: ExtensionContext) {
	if (cached.length === 0) {
		ctx.ui.setStatus(STATUS_ID, "Claude memories: none found");
	} else {
		ctx.ui.setStatus(STATUS_ID, `Claude memories: ${cached.length} file(s)`);
	}
}

export default function claudeMemoriesExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		cached = scan(ctx.cwd);
		setStatus(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (cached.length === 0) return;
		if (!indexEnabled()) return;
		return { systemPrompt: event.systemPrompt + buildIndexBlock(cached) };
	});

	pi.on("input", async (event) => {
		if (event.source === "extension") return { action: "continue" };
		if (cached.length === 0) return { action: "continue" };

		const { matched, stripped } = matchTrigger(event.text);
		const shouldInject = matched || forceInjectNext;
		if (!shouldInject) return { action: "continue" };
		forceInjectNext = false;

		const injection = buildInjectionBlock(cached);
		const remainder = (matched ? stripped : event.text).trim();
		const tail = remainder.length > 0 ? remainder : "(Please acknowledge the loaded memories.)";
		return {
			action: "transform",
			text: `${injection}\n\n${tail}`,
		};
	});

	pi.registerCommand("memories-refresh", {
		description: "Rescan Claude memory and CLAUDE.md locations",
		handler: async (_args, ctx) => {
			cached = scan(ctx.cwd);
			setStatus(ctx);
			ctx.ui.notify(
				cached.length === 0
					? "No Claude memory files found."
					: `Claude memories: ${cached.length} file(s) cached.`,
				cached.length === 0 ? "warning" : "info",
			);
		},
	});

	pi.registerCommand("memories-list", {
		description: "List cached Claude memory files",
		handler: async (_args, ctx) => {
			if (cached.length === 0) {
				ctx.ui.notify("No Claude memory files found.", "info");
				return;
			}
			const lines = cached.map(
				(s) => `${s.scope === "project" ? "[proj]" : "[user]"} ${s.id} — ${s.path}`,
			);
			ctx.ui.notify(`Cached memories:\n${lines.join("\n")}`, "info");
		},
	});

	pi.registerCommand("memories-show", {
		description: "Print the contents of one cached memory file",
		getArgumentCompletions: (prefix) => {
			const q = prefix.trim().toLowerCase();
			const items = cached
				.map((s) => ({ value: s.id, label: `${s.id} — ${s.path}` }))
				.filter((item) => !q || item.value.toLowerCase().includes(q));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx: ExtensionCommandContext) => {
			if (cached.length === 0) {
				ctx.ui.notify("No Claude memory files cached. Run /memories-refresh.", "warning");
				return;
			}
			let id = args.trim();
			if (!id) {
				const options = cached.map((s) => `${s.id} — ${s.path}`);
				const selected = await ctx.ui.select("Choose a memory file", options);
				if (!selected) return;
				id = selected.split(" — ", 1)[0] ?? "";
			}
			const source = cached.find((s) => s.id === id);
			if (!source) {
				ctx.ui.notify(`Not cached: ${id}`, "error");
				return;
			}
			ctx.ui.notify(`${source.path}\n\n${source.content}`, "info");
		},
	});

	pi.registerCommand("memories-load", {
		description: "Force-inject all cached Claude memories into the next turn",
		handler: async (_args, ctx) => {
			if (cached.length === 0) {
				ctx.ui.notify("No Claude memory files cached. Run /memories-refresh.", "warning");
				return;
			}
			forceInjectNext = true;
			ctx.ui.notify(
				`Will inject ${cached.length} memory file(s) on the next turn.`,
				"info",
			);
		},
	});
}
