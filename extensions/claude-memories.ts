import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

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
const MAX_IMPORT_DEPTH = 5;

const ORANGE = "\x1b[38;5;208m";
const RESET = "\x1b[0m";
const LABEL = `${ORANGE}Claude Memories${RESET}`;

type MemorySource = {
	id: string;
	label: string;
	path: string;
	content: string;
	kind: "memory-index" | "memory-file" | "claude-md";
	scope: "project" | "user";
};

function claudeRoot(): string {
	const override = process.env.PI_CLAUDE_MEMORIES_DIR?.trim();
	return override || path.join(os.homedir(), ".claude");
}

function encodePath(p: string): string {
	return p.replace(/\//g, "-");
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

function ancestorDirs(cwd: string): string[] {
	const out: string[] = [];
	let current = path.resolve(cwd);
	const root = path.parse(current).root;
	while (true) {
		out.push(current);
		if (current === root) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return out;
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

function expandHome(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

function resolveImportTarget(rawRef: string, fromFile: string): string | null {
	const ref = expandHome(rawRef.trim());
	if (!ref.toLowerCase().endsWith(".md")) return null;
	const baseDir = path.dirname(fromFile);
	const abs = path.isAbsolute(ref) ? path.resolve(ref) : path.resolve(baseDir, ref);
	return abs;
}

function extractReferences(content: string): string[] {
	const refs = new Set<string>();
	// Markdown links: [text](path.md) — skip http(s) and mailto
	const linkRegex = /\[[^\]]+\]\(([^)\s]+\.md)\)/g;
	for (const m of content.matchAll(linkRegex)) {
		const target = m[1];
		if (!target) continue;
		if (/^(https?|mailto|data):/i.test(target)) continue;
		refs.add(target);
	}
	// Claude @imports: @path/to/file.md — preceded by whitespace, start-of-line, or `(`
	const importRegex = /(?:^|[\s(])@((?:~\/|\.{0,2}\/|\/)?[^\s)@]+\.md)(?=[\s)]|[.,;:!?]|$)/gm;
	for (const m of content.matchAll(importRegex)) {
		const target = m[1];
		if (target) refs.add(target);
	}
	return [...refs];
}

type GatherOptions = {
	allowedRoots: string[];
	visited: Set<string>;
	sources: MemorySource[];
	scope: "project" | "user";
	idPrefix: string;
};

function gatherTransitively(
	file: string,
	content: string,
	depth: number,
	opts: GatherOptions,
): void {
	if (depth > MAX_IMPORT_DEPTH) return;
	for (const ref of extractReferences(content)) {
		const abs = resolveImportTarget(ref, file);
		if (!abs) continue;
		if (opts.visited.has(abs)) continue;
		const inAllowed = opts.allowedRoots.some((root) => isAncestorOf(root, abs));
		if (!inAllowed) continue;
		const body = safeRead(abs);
		if (body == null) continue;
		opts.visited.add(abs);
		opts.sources.push({
			id: `${opts.idPrefix}/${path.basename(abs)}`,
			label: path.basename(abs),
			path: abs,
			content: body,
			kind: "memory-file",
			scope: opts.scope,
		});
		gatherTransitively(abs, body, depth + 1, opts);
	}
}

function findProjectMemoryDir(cwd: string, root: string): string | null {
	const userHome = path.resolve(os.homedir());
	for (const dir of ancestorDirs(cwd)) {
		if (path.resolve(dir) === userHome) continue;
		const candidate = path.join(root, "projects", encodePath(dir), "memory", "MEMORY.md");
		if (safeRead(candidate) != null) return path.dirname(candidate);
	}
	return null;
}

function scan(cwd: string): MemorySource[] {
	const found: MemorySource[] = [];
	const root = claudeRoot();
	const visited = new Set<string>();

	const projectMemoryDir = findProjectMemoryDir(cwd, root);
	if (projectMemoryDir) {
		const indexPath = path.join(projectMemoryDir, "MEMORY.md");
		const indexContent = safeRead(indexPath);
		if (indexContent != null) {
			visited.add(indexPath);
			found.push({
				id: "project/MEMORY.md",
				label: "project memory index",
				path: indexPath,
				content: indexContent,
				kind: "memory-index",
				scope: "project",
			});
			gatherTransitively(indexPath, indexContent, 1, {
				allowedRoots: [projectMemoryDir, root],
				visited,
				sources: found,
				scope: "project",
				idPrefix: "project",
			});
		}
	}

	const userSlug = encodePath(os.homedir());
	const userMemoryDir = path.join(root, "projects", userSlug, "memory");
	const userIndexPath = path.join(userMemoryDir, "MEMORY.md");
	if (!visited.has(userIndexPath)) {
		const userIndexContent = safeRead(userIndexPath);
		if (userIndexContent != null) {
			visited.add(userIndexPath);
			found.push({
				id: "user/MEMORY.md",
				label: "user memory index",
				path: userIndexPath,
				content: userIndexContent,
				kind: "memory-index",
				scope: "user",
			});
			gatherTransitively(userIndexPath, userIndexContent, 1, {
				allowedRoots: [userMemoryDir, root],
				visited,
				sources: found,
				scope: "user",
				idPrefix: "user",
			});
		}
	}

	// pi's DefaultResourceLoader already walks cwd→root for CLAUDE.md/AGENTS.md and
	// checks ~/.pi/agent/CLAUDE.md, so we only load files it misses:
	// - cwd/.claude/CLAUDE.md (pi doesn't descend into subdirs)
	// - ~/.claude/CLAUDE.md when ~/.claude is not an ancestor of cwd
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
	for (const cand of claudeMdCandidates) {
		const resolved = path.resolve(cand.abs);
		if (visited.has(resolved)) continue;
		const content = safeRead(resolved);
		if (content == null) continue;
		visited.add(resolved);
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

export default function claudeMemoriesExtension(pi: ExtensionAPI) {
	let cached: MemorySource[] = [];
	let forceInjectNext = false;

	function updateStatus(ctx: ExtensionContext) {
		const suffix =
			cached.length === 0 ? "none found" : `${cached.length} file(s)`;
		ctx.ui.setStatus(STATUS_ID, `${LABEL}: ${suffix}`);
	}

	pi.on("session_start", async (_event, ctx) => {
		cached = scan(ctx.cwd);
		updateStatus(ctx);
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
			updateStatus(ctx);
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
