/**
 * Reads a real repository so the producer can work from the actual source
 * instead of writing a placeholder patch.
 *
 * Only the file tree comes from the rate-limited GitHub API (one call per repo
 * per hour, cached); file bodies are pulled from raw.githubusercontent.com,
 * which is not part of that budget. Nothing is cloned to disk.
 */

export interface RepoTree {
  full: string;
  ref: string;
  paths: string[];
  sizeOf: Map<string, number>;
}

export interface SourceFile {
  path: string;
  content: string;
  bytes: number;
}

export interface PatchFile {
  path: string;
  added: number;
  removed: number;
  hunks: number;
  created: boolean;
}

export interface PatchCheck {
  ok: boolean;
  files: PatchFile[];
  hunks: number;
  problems: string[];
}

const TREE_TTL_MS = 60 * 60 * 1000;
const treeCache = new Map<string, { tree: RepoTree; at: number }>();

const SOURCE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|h|hpp|vue|svelte|md|mdx|css|scss|sql|sh|yml|yaml|toml|json)$/i;

const SKIP_PATH =
  /(^|\/)(node_modules|dist|build|out|vendor|Pods|\.git|coverage|__snapshots__|fixtures?|assets|images|fonts|locales|translations)\//i;

const SKIP_FILE = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.|\.map$|\.snap$|\.svg$|\.png$|\.jpe?g$|\.gif$|\.webp$|\.ico$|\.pdf$)/i;

/** Largest file we will fetch at all; bigger than this is generated or data. */
const MAX_FILE_BYTES = 2_000_000;
/** Files above this size are not offered as change candidates (they are still read when a
 * definition lives there, via a window around the name). */
const MAX_RANK_BYTES = 160_000;

const STOP = new Set(
  "the and for with that this from when does not have been into your you our its are was were will would should could their there then than which while about after before first last only also same such some more most other over under between using used make made need needs must cannot gets one two all any but his her has had how why what where who whom whose into onto off out up down now new old get set add fix bug issue problem expected actual behaviour behavior".split(
    " ",
  ),
);

/** `https://github.com/owner/repo/issues/123` → owner/repo, for GitHub listings only. */
export function parseGithubListing(url: string): { full: string; number?: string } | null {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)/i.exec(url);
  if (!m) return null;
  return { full: `${m[1]}/${m[2]}`, number: m[3] };
}

/** Where to create the token; shown by /api/health and in rate-limit logs. */
export const GITHUB_TOKEN_URL = "https://github.com/settings/tokens";

const PLACEHOLDER_TOKEN = /^(your[-_ ]?token.*|your[-_ ]?github.*|replace[-_ ]?me.*|changeme.*|xxx+|<.*>)$/i;

/** The token, or undefined when it is absent or still a placeholder. */
export function githubToken(): string | undefined {
  const raw = process.env.GITHUB_TOKEN?.trim();
  if (!raw || raw.length < 20 || PLACEHOLDER_TOKEN.test(raw)) return undefined;
  return raw;
}

/** The health flag: are GitHub reads authenticated? */
export function githubAuthenticated(): boolean {
  return Boolean(githubToken());
}

function ghHeaders(): Record<string, string> {
  const token = githubToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

export async function readRepoTree(full: string, log: (m: string) => void): Promise<RepoTree | null> {
  const cached = treeCache.get(full);
  if (cached && Date.now() - cached.at < TREE_TTL_MS) {
    log(`↳ using the cached tree for ${full} (${cached.tree.paths.length} files)`);
    return cached.tree;
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${full}/git/trees/HEAD?recursive=1`, {
      signal: AbortSignal.timeout(25_000),
      headers: { accept: "application/vnd.github+json", ...ghHeaders() },
    });
    if (!res.ok) {
      const limited = res.status === 403 || res.status === 429;
      log(
        `! tree request for ${full} failed: ${res.status} ${res.statusText}${
          limited && !githubAuthenticated()
            ? ` — unauthenticated GitHub allows 60 requests/hour, which runs out before the definitions a patch calls are read; set GITHUB_TOKEN in .env (create one at ${GITHUB_TOKEN_URL})`
            : limited
              ? " — GitHub rate limit or token permissions; check GITHUB_TOKEN"
              : ""
        }`,
      );
      return null;
    }
    const data = (await res.json()) as {
      tree?: { path: string; type: string; size?: number }[];
      truncated?: boolean;
    };
    const sizeOf = new Map<string, number>();
    const paths: string[] = [];
    for (const entry of data.tree ?? []) {
      if (entry.type !== "blob") continue;
      if (!SOURCE_EXT.test(entry.path) || SKIP_PATH.test(entry.path) || SKIP_FILE.test(entry.path)) continue;
      if ((entry.size ?? 0) > MAX_FILE_BYTES) continue;
      paths.push(entry.path);
      sizeOf.set(entry.path, entry.size ?? 0);
    }
    if (!paths.length) {
      log(`! ${full} has no readable source files at HEAD`);
      return null;
    }
    if (data.truncated) log(`! GitHub truncated the tree for ${full} — the file list is partial`);
    const tree: RepoTree = { full, ref: "HEAD", paths, sizeOf };
    treeCache.set(full, { tree, at: Date.now() });
    return tree;
  } catch (err) {
    log(`! tree request for ${full} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function tokens(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 4 || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(raw);
  }
  return [...out];
}

/**
 * Ranks repository files by how well their path matches the listing, so the
 * model gets a shortlist instead of being asked to guess a path that may not
 * exist. Explicit paths quoted in the issue body always rank first.
 */
export function candidatePaths(tree: RepoTree, text: string, limit = 90): string[] {
  const toks = tokens(text);
  const quoted = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z0-9_./-]+\.(?:tsx?|jsx?|py|go|rs|java|kt|swift|rb|php|cs|vue|svelte|css|scss)/g)) {
    quoted.add(m[0].replace(/^\.\//, "").toLowerCase());
  }
  const quotedBases = new Set([...quoted].map((p) => p.split("/").pop() ?? p));

  const scored = tree.paths.map((path) => {
    if ((tree.sizeOf.get(path) ?? 0) > MAX_RANK_BYTES) return { path, score: 0 };
    const low = path.toLowerCase();
    const segs = low.split(/[/._-]+/).filter(Boolean);
    const segSet = new Set(segs);
    const base = segs[segs.length - 1] ?? "";
    let score = 0;
    for (const tok of toks) {
      if (segSet.has(tok)) score += 6;
      else if (low.includes(tok)) score += tok.length >= 6 ? 3 : 2;
    }
    if (quoted.has(low) || quotedBases.has(`${base}`)) score += 12;
    else if ([...quoted].some((q) => low.endsWith(q))) score += 8;
    if (/\.(tsx?|jsx?|py|go|rs|swift|kt)$/.test(low)) score += 1;
    if (/(^|\/)(test|tests|__tests__)\//.test(low) || /\.(test|spec)\./.test(low)) score -= 1;
    const depth = path.split("/").length;
    score -= Math.max(0, depth - 5) * 0.4;
    return { path, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
    .slice(0, limit)
    .map((s) => s.path);
}

export async function readFiles(
  full: string,
  paths: string[],
  log: (m: string) => void,
  perFileChars = 9000,
  totalChars = 36_000,
  needles: string[] = [],
): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  let budget = totalChars;
  for (const path of paths) {
    if (budget <= 500) {
      log(`! source budget reached — ${path} not read`);
      continue;
    }
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${full}/HEAD/${path}`, {
        signal: AbortSignal.timeout(15_000),
        headers: { "user-agent": "AutonomeConcourse/1.0", ...ghHeaders() },
      });
      if (!res.ok) {
        log(`! ${path} could not be read (${res.status})`);
        continue;
      }
      const text = await res.text();
      const cap = Math.min(perFileChars, budget);
      let content = text;
      if (text.length > cap) {
        // A big module still matters when one function in it is called: take the
        // window around that name instead of the first N characters.
        const hit = needles.map((n) => text.search(new RegExp(`function\\s+${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`))).find((i) => i > 0);
        if (hit !== undefined) {
          const from = Math.max(0, hit - Math.floor(cap / 4));
          content = `… ${from} chars skipped …\n${text.slice(from, from + cap)}\n… truncated at ${cap} chars`;
          log(`↳ ${path} is large — read the section around the called function`);
        } else {
          content = `${text.slice(0, cap)}\n… truncated at ${cap} chars`;
        }
      }
      budget -= content.length;
      out.push({ path, content, bytes: text.length });
    } catch (err) {
      log(`! ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/**
 * Translation keys introduced on added lines, e.g. translate('billPay.billSent').
 * A key that is not defined in the language table ships a missing string, so it
 * is checked against the real file rather than left to the reviewer's eye.
 */
export function translateKeysInDiff(patch: string): string[] {
  const keys = new Set<string>();
  for (const raw of patch.split("\n")) {
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    for (const m of raw.matchAll(/\btranslate(?:Localized)?\(\s*['"`]([A-Za-z0-9_.]+)['"`]/g)) {
      const key = m[1];
      if (/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(key)) keys.add(key);
    }
  }
  return [...keys];
}

/** Downloads one file whole — language tables are far larger than a source window. */
export async function readRawFile(full: string, path: string, cap = 4_000_000): Promise<string | null> {
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${full}/HEAD/${path}`, {
      signal: AbortSignal.timeout(25_000),
      headers: { "user-agent": "AutonomeConcourse/1.0", ...ghHeaders() },
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.slice(0, cap);
  } catch {
    return null;
  }
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Reads `name(arg, arg)` off a single line, resolving balanced parens. */
function callOnLine(line: string): { name: string; args: string[] } | null {
  const m = /([A-Za-z_$][\w$]*)\s*\(/.exec(line);
  if (!m) return null;
  const name = m[1];
  if (/^(if|for|while|switch|catch|return|function|typeof|await|new|else)$/.test(name)) return null;
  const start = m.index + m[0].length;
  let depth = 1;
  let i = start;
  for (; i < line.length; i += 1) {
    if (line[i] === "(") depth += 1;
    else if (line[i] === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;
  const inner = line.slice(start, i);
  if (inner.includes("...")) return null;
  return { name, args: splitTopLevel(inner) };
}

/** Parameter bounds of a function defined in the files that were actually read. */
function definitionArity(
  files: SourceFile[],
  name: string,
): { path: string; min: number; max: number } | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`(?:function\\s+${escaped}\\s*|(?:const|let)\\s+${escaped}\\s*=\\s*(?:async\\s*)?)\\(`, "m");
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    const m = head.exec(file.content);
    if (!m) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < file.content.length; i += 1) {
      if (file.content[i] === "(") depth += 1;
      else if (file.content[i] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const params = splitTopLevel(file.content.slice(m.index + m[0].length, i));
    if (params.some((p) => p.includes("..."))) return null;
    const optional = params.filter((p) => /^[^:]*[?]\s*:|=[^=]/.test(p)).length;
    return { path: file.path, min: params.length - optional, max: params.length };
  }
  return null;
}

/**
 * Accepts the diff shapes models actually emit: with or without `diff --git`
 * headers, with or without the `a/` `b/` prefixes, inside a markdown fence, or
 * in the `*** Update File:` style. Everything is rewritten to git's own format
 * so the validator and the operator see one canonical patch.
 */
export function normalizeDiff(input: string): string {
  let text = input.replace(/\r\n/g, "\n").trim();
  text = text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/, "").trim();
  const lines = text.split("\n");
  const out: string[] = [];

  for (const line of lines) {
    if (/^\*\*\* (Begin|End) Patch/i.test(line)) continue;

    const update = /^\*\*\* (?:Update|Add) File:\s*(\S+)\s*$/.exec(line.trim());
    if (update) {
      out.push(`diff --git a/${update[1]} b/${update[1]}`, `--- a/${update[1]}`, `+++ b/${update[1]}`);
      continue;
    }

    const minus = /^---\s+(?:a\/)?(\S+)\s*$/.exec(line);
    if (minus) {
      out.push(`--- a/${minus[1]}`);
      continue;
    }

    const plus = /^\+\+\+\s+(?:b\/)?(\S+)\s*$/.exec(line);
    if (plus) {
      out.push(`+++ b/${plus[1]}`);
      const before = out[out.length - 3];
      if (!before || !before.startsWith("diff --git ")) {
        out.splice(Math.max(0, out.length - 2), 0, `diff --git a/${plus[1]} b/${plus[1]}`);
      }
      continue;
    }

    out.push(line);
  }

  return out.join("\n").trim();
}

/** Every function the diff calls on an added line. */
export function calleeNames(patch: string): string[] {
  const names = new Set<string>();
  for (const raw of patch.split("\n")) {
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const call = callOnLine(raw.slice(1));
    if (call) names.add(call.name);
  }
  return [...names];
}

/** Calls whose definition is not among the files already read. */
export function missingDefinitions(files: SourceFile[], names: string[]): string[] {
  return names.filter((n) => !definitionArity(files, n));
}

const ALIASES: [string, string][] = [
  ["@libs/", "src/libs/"],
  ["@pages/", "src/pages/"],
  ["@components/", "src/components/"],
  ["@hooks/", "src/hooks/"],
  ["@userActions/", "src/libs/actions/"],
  ["@selectors/", "src/selectors/"],
  ["@navigation/", "src/libs/Navigation/"],
  ["@styles/", "src/styles/"],
  ["@src/", "src/"],
];

function joinPath(dir: string, spec: string): string {
  const stack = dir ? dir.split("/") : [];
  for (const part of spec.split("/")) {
    if (part === "..") stack.pop();
    else if (part !== "." && part !== "") stack.push(part);
  }
  return stack.join("/");
}

/** Resolves the module that exports a called function, so its signature can be checked. */
export function importCandidatesFor(file: SourceFile, names: string[], tree: RepoTree): string[] {
  const known = new Set(tree.paths);
  const out: string[] = [];
  for (const m of file.content.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const imported = m[1]
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, ""));
    if (!imported.some((i) => names.includes(i))) continue;
    let base = m[2];
    for (const [alias, real] of ALIASES) if (base.startsWith(alias)) base = real + base.slice(alias.length);
    if (base.startsWith(".")) base = joinPath(file.path.split("/").slice(0, -1).join("/"), base);
    if (!base.startsWith("src/")) continue;
    for (const ext of [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"]) {
      const candidate = `${base}${ext}`;
      if (known.has(candidate)) {
        out.push(candidate);
        break;
      }
    }
  }
  return [...new Set(out)];
}

/**
 * Catches the most common fake-looking diff: a call site gains an argument the
 * function it calls does not accept. TypeScript rejects that, so the patch
 * cannot be what a maintainer merges.
 */
function checkCallArity(patch: string, files: SourceFile[]): string[] {
  const problems: string[] = [];
  for (const raw of patch.split("\n")) {
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const call = callOnLine(raw.slice(1));
    if (!call) continue;
    const def = definitionArity(files, call.name);
    if (!def) continue;
    if (call.args.length > def.max || call.args.length < def.min) {
      problems.push(
        `${call.name}() is called with ${call.args.length} argument(s) but ${def.path} defines ${
          def.min === def.max ? def.max : `${def.min}-${def.max}`
        } — this would fail typecheck`,
      );
    }
  }
  return [...new Set(problems)];
}

/**
 * Checks a diff against the real tree and source: paths must exist, line
 * numbers must be in range, and each hunk must carry context that actually
 * appears in the file. This is what stops a plausible-looking fake patch.
 */
export function validatePatch(rawPatch: string, tree: RepoTree, files: SourceFile[]): PatchCheck {
  const patch = normalizeDiff(rawPatch);
  const problems: string[] = [];
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const known = new Set(tree.paths);
  const out: PatchFile[] = [];
  let hunks = 0;

  if (!/^diff --git |^--- /m.test(patch)) problems.push("no file headers — this is not a unified diff");
  if (!/^@@ /m.test(patch)) problems.push("no @@ hunk headers — nothing would be applied");
  if (/<<<<<<<|>>>>>>>|TODO:|<placeholder>|\[insert /i.test(patch)) {
    problems.push("diff contains merge markers or placeholder text");
  }

  const sections = patch.split(/^(?=diff --git )/m).filter((s) => s.trim());
  for (const section of sections) {
    const header = /^\+\+\+ b\/(.+)$/m.exec(section);
    const minus = /^--- (?:a\/(.+)|(\/dev\/null))$/m.exec(section);
    const path = header?.[1]?.trim();
    if (!path) {
      problems.push("a file section has no +++ b/<path> line");
      continue;
    }
    const created = Boolean(minus?.[2]);
    const lines = section.split("\n");
    const added = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const removed = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;

    if (!created && !known.has(path)) {
      problems.push(`${path} does not exist in ${tree.full}@HEAD — a change there cannot apply`);
    }

    const source = byPath.get(path);
    const sourceLines = source ? source.split("\n").length : 0;
    let fileHunks = 0;
    let checkedContext = 0;
    let matchedContext = 0;

    for (let i = 0; i < lines.length; i++) {
      const m = HUNK_RE.exec(lines[i]);
      if (!m) continue;
      fileHunks++;
      hunks++;
      const start = Number(m[1]);
      const span = m[2] === undefined ? 1 : Number(m[2]);
      if (!created && source && start > sourceLines + 1) {
        problems.push(`${path}: hunk starting at line ${start} is past the end of the file (${sourceLines} lines)`);
      }
      if (!created && source && start + span > sourceLines + 1) {
        problems.push(`${path}: hunk at line ${start} claims ${span} lines but the file has ${sourceLines}`);
      }
      // First few context lines of the hunk should exist verbatim in the file.
      const context: string[] = [];
      for (let j = i + 1; j < lines.length && context.length < 4; j++) {
        if (HUNK_RE.test(lines[j]) || /^diff --git /.test(lines[j])) break;
        if (lines[j].startsWith(" ")) context.push(lines[j].slice(1).trim());
      }
      if (source && context.length) {
        checkedContext++;
        if (context.some((c) => c.length > 3 && source.includes(c))) matchedContext++;
      }
    }

    if (!fileHunks) problems.push(`${path}: no hunks in this file section`);
    if (source && checkedContext && !matchedContext) {
      problems.push(`${path}: no hunk context was found verbatim in the real file — the diff would not apply`);
    }

    out.push({ path, added, removed, hunks: fileHunks, created });
  }

  if (!out.length) problems.push("the diff does not touch any file");
  if (out.length && out.every((f) => f.added === 0)) problems.push("the diff adds no lines");
  problems.push(...checkCallArity(patch, files));

  return { ok: problems.length === 0, files: out, hunks, problems: [...new Set(problems)].slice(0, 10) };
}
