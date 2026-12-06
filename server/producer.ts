/**
 * Repo-grounded producer.
 *
 * Reads the real issue's repository — tree first, then the files most likely to
 * hold the fix — and asks the model for a unified diff against that source. The
 * diff is then checked against the real tree (paths, line numbers, hunk context)
 * and repaired once if it does not hold up.
 */
import type { Deliverable, Opportunity, Plan } from "../shared/types.ts";
import { patchIsUsable } from "./gate.ts";
import { callJson, callModel } from "./llm.ts";
import {
  calleeNames,
  candidatePaths,
  normalizeDiff,
  importCandidatesFor,
  missingDefinitions,
  parseGithubListing,
  readFiles,
  readRawFile,
  readRepoTree,
  translateKeysInDiff,
  validatePatch,
  type RepoTree,
  type SourceFile,
} from "./repo.ts";
import { tidy } from "./util.ts";

const DIFF_RULES = `OUTPUT SHAPE — one section per file, exactly these header lines, no other preamble:

diff --git a/path/to/File.tsx b/path/to/File.tsx
--- a/path/to/File.tsx
+++ b/path/to/File.tsx
@@ -12,7 +12,8 @@
 (context line)
-(removed line)
+(added line)
 (context line)

HARD RULES
- Change only files whose real content is shown to you, or files that exist in FILE LIST.
- Hunk headers must use the real line numbers from the numbered source below.
- Context lines must be copied verbatim from the source (the "N| " prefix is NOT part of the line).
- Keep each hunk tight: 3 lines of context on each side.
- No placeholders, no "…", no invented functions, imports or props that do not exist.
- If the fix needs a file you have not been shown, say so in the notes instead of inventing it.`;

function numbered(files: SourceFile[]): string {
  return files
    .map((f) => {
      const lines = f.content.split("\n");
      const body = lines.map((line, i) => `${String(i + 1).padStart(4, " ")}| ${line}`).join("\n");
      return `=== FILE: ${f.path} (${lines.length} lines${f.content.includes("truncated at") ? ", truncated — line numbers stop here" : ""}) ===\n${body}`;
    })
    .join("\n\n");
}

function stripFence(text: string): string {
  let t = text.trim();
  t = t.replace(/^```(?:diff|patch)?\s*/i, "").replace(/```\s*$/, "");
  const start = t.search(/^(diff --git |--- |\*\*\* Update File)/m);
  if (start > 0) t = t.slice(start);
  return normalizeDiff(t);
}

/**
 * Builds a patch-backed deliverable, or returns null when the repository route
 * cannot be used (non-GitHub listing, tree unavailable, model unavailable).
 */
export async function produceFromRepo(input: {
  opp: Opportunity;
  plan: Plan;
  /** the reviewer's outstanding objections, when this is a rework pass */
  feedback?: string[];
  report: (msg: string) => void;
}): Promise<Deliverable | null> {
  const { opp, plan, report } = input;
  const feedback = (input.feedback ?? []).filter((f) => f.trim());
  const parsed = parseGithubListing(opp.url);
  if (!parsed) return null;

  const feedbackBlock = feedback.length
    ? `\n\nREVIEWER FEEDBACK — your previous diff for this issue was rejected. This is your one rework pass. Every point below must be resolved in the new diff, or the approach must change so the point no longer applies:\n${feedback
        .map((f, i) => `${i + 1}. ${f}`)
        .join("\n")}`
    : "";

  if (feedback.length) report(`Rework pass · ${feedback.length} reviewer issue(s) to resolve`);

  report(`Opening ${parsed.full} at HEAD to read the real source — no clone, no placeholder`);
  const tree = await readRepoTree(parsed.full, report);
  if (!tree) {
    report("Could not read the repository tree — cannot ground a patch in real code");
    return null;
  }
  report(`Repository tree loaded · ${tree.paths.length} readable source files`);

  // A listing can point at an index repository — a README of bounties, an issues-only
  // meta repo — where the only "change" available is flipping a status label. That is
  // not the work, so there is no patch to write and none is invented.
  const code = tree.paths.filter((p) =>
    /\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|php|cs|cpp|cc|h|hpp|vue|svelte)$/i.test(p),
  );
  if (!code.length) {
    report(
      `${parsed.full} holds no source files — only ${tree.paths.length} doc/config file(s). The task is not in this repository, so no patch is written.`,
    );
    return null;
  }

  const shortlist = candidatePaths(tree, `${opp.title}\n${opp.excerpt}`, 90);
  report(`Ranked ${shortlist.length} candidate file(s) against the issue text`);

  let files = await chooseAndRead(opp, plan, tree, shortlist, report);
  if (!files.length) {
    report("No repository file could be read — falling back to a prose draft");
    return null;
  }
  const kb = Math.round(files.reduce((n, f) => n + f.bytes, 0) / 1024);
  report(`Read ${files.length} real file(s) · ${kb} KB of source: ${files.map((f) => f.path).join(", ")}`);

  const brief = `REPOSITORY: ${parsed.full} @ HEAD
ISSUE: ${opp.url}
TITLE: ${opp.title}
ADVERTISED PAYOUT: ${opp.payoutHintUsd ? `$${opp.payoutHintUsd}` : "not stated"}
ISSUE BODY:
${opp.excerpt}

PLAN:
${plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}
ACCEPTANCE:
${plan.acceptance.map((a) => `- ${a}`).join("\n")}

FILE LIST (paths that exist in this repository, for orientation only):
${shortlist.slice(0, 40).join("\n")}

NUMBERED SOURCE (the real files at HEAD):
${numbered(files)}`;

  report("Writing the diff against the real source…");
  const first = await callModel(
    `You are the producer agent on a real open-source issue in ${parsed.full}. You write the change the maintainers would merge, not a description of one.\n\n${DIFF_RULES}\n\nReply with the unified diff only — no prose, no JSON, no markdown fence.`,
    `${brief}${feedbackBlock}\n\nReturn the unified diff.`,
    6000,
    180_000,
  );
  if (!first.ok) {
    report(`Model could not write a diff (${first.error}) — falling back to a prose draft`);
    return null;
  }

  let diff = stripFence(first.text);
  let check = validatePatch(diff, tree, files);

  // A call site can only be judged against the function it calls, so pull in the
  // module that defines anything the diff invokes but we have not read.
  const missing = missingDefinitions(files, calleeNames(diff));
  if (missing.length) {
    const wanted = [...new Set(files.flatMap((f) => importCandidatesFor(f, missing, tree)))]
      .filter((p) => !files.some((f) => f.path === p))
      .slice(0, 2);
    if (wanted.length) {
      report(`Diff calls ${missing.join(", ")} — reading the module(s) that define them: ${wanted.join(", ")}`);
      const extra = await readFiles(tree.full, wanted, report, 6000, 12_000, missing);
      files = [...files, ...extra];
      check = validatePatch(diff, tree, files);
      report(
        check.ok
          ? `Signatures resolved · diff still validates (${check.files.length} file(s), ${check.hunks} hunk(s))`
          : `Signature check flags: ${check.problems[0]}`,
      );
    } else {
      report(`Diff calls ${missing.join(", ")} but no defining module could be resolved — the reviewer will treat that as unverified`);
    }
  }

  // A translate() key that the language table does not define is a missing-string
  // bug the reviewer should not have to spot by eye (it passed one at 95/100).
  const keyProblems = await languageKeyProblems(diff, tree, report);
  if (keyProblems.length) {
    check.problems.push(...keyProblems);
    check.ok = false;
  }

  report(
    check.ok
      ? `Diff checked against ${parsed.full}@HEAD · ${check.files.length} file(s), ${check.hunks} hunk(s), all paths real`
      : `Diff needs repair: ${check.problems[0]}`,
  );

  if (!check.ok && check.problems.length) {
    report("Asking the producer to repair the diff against the validation report…");
    const repair = await callModel(
      `You are the producer agent correcting a unified diff for ${parsed.full} so it applies cleanly at HEAD.\n\n${DIFF_RULES}\n\nReply with the corrected unified diff only.`,
      `${brief}\n\nYOUR PREVIOUS DIFF:\n${tidy(diff, 9000)}${feedbackBlock}\n\nA validator found these problems against the real repository:\n${check.problems
        .map((p) => `- ${p}`)
        .join("\n")}\n\nFix every problem. Reuse the real line numbers and verbatim context above.`,
      6000,
      180_000,
    );
    if (repair.ok) {
      const repaired = stripFence(repair.text);
      const recheck = validatePatch(repaired, tree, files); // re-checked with the definition files included
      if (recheck.ok || recheck.problems.length < check.problems.length) {
        diff = repaired;
        check = recheck;
        report(
          recheck.ok
            ? `Repaired diff now applies against the real tree · ${recheck.files.length} file(s), ${recheck.hunks} hunk(s)`
            : `Repaired diff is better but still flagged: ${recheck.problems[0]}`,
        );
      } else {
        report("Repair did not improve the diff — keeping the original and recording the problems");
      }
    } else {
      report(`Repair call failed (${repair.error})`);
    }
  }

  // Structural gate: a diff with no file section, or with no hunk in it, is not a
  // patch. An earlier run saved exactly that and the reviewer then scored an empty
  // diff as if there were a change in front of it. Nothing is stored here instead.
  if (!diff.trim() || !patchIsUsable(check)) {
    report(
      !diff.trim()
        ? "Producer returned no diff at all — not saving an empty patch"
        : `Producer returned ${check.files.length} file(s) and ${check.hunks} hunk(s) — not saving a 0-file patch`,
    );
    return null;
  }

  const prose = await describe(opp, diff, check.files.map((f) => f.path), feedback);
  const body = composeBody(opp, tree, files, check, prose, diff);

  return {
    title: prose.title ?? `${opp.title} — patch`,
    body,
    engine: "model",
    verification: prose.testing,
    patch: {
      repo: parsed.full,
      ref: "HEAD",
      read: files.map((f) => f.path),
      files: check.files.map((f) => ({
        path: f.path,
        change: prose.changes?.find((c) => c.path === f.path)?.change ?? (f.created ? "new file" : "modified"),
        added: f.added,
        removed: f.removed,
        created: f.created,
      })),
      hunks: check.hunks,
      diff,
      problems: check.problems,
    },
  };
}

/** Every translate() key the diff adds must already exist in the English table. */
async function languageKeyProblems(
  diff: string,
  tree: RepoTree,
  report: (m: string) => void,
): Promise<string[]> {
  const keys = translateKeysInDiff(diff);
  if (!keys.length) return [];
  const langPath = tree.paths.find(
    (p) => /(^|\/)(en|en-US|en-GB)\.(ts|tsx|json|js)$/i.test(p) && /(languages?|i18n|locales?)/i.test(p),
  );
  if (!langPath) {
    report(`! diff adds ${keys.length} translate() key(s) but no English language table was found to check them`);
    return [];
  }
  const text = await readRawFile(tree.full, langPath);
  if (!text) {
    report(`! could not read ${langPath} — translation keys left unchecked`);
    return [];
  }
  const missing = keys.filter((key) => {
    const leaf = key.split(".").pop()!;
    const name = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`(^|[^A-Za-z0-9_$])${name}\\s*:`, "m").test(text);
  });
  report(
    `Checked ${keys.length} translate() key(s) against ${langPath} · ${
      missing.length ? `${missing.length} not defined` : "all defined"
    }`,
  );
  return missing.map(
    (key) =>
      `translate('${key}') is used in the added lines but "${key
        .split(".")
        .pop()}" is not defined anywhere in ${langPath} — that ships a missing translation string`,
  );
}

/** The model names the files worth reading; anything it invents is discarded. */
async function chooseAndRead(
  opp: Opportunity,
  plan: Plan,
  tree: RepoTree,
  shortlist: string[],
  report: (m: string) => void,
): Promise<SourceFile[]> {
  const known = new Set(tree.paths);
  let paths: string[] = [];

  if (shortlist.length) {
    const pick = await callJson<{ files?: { path?: string; why?: string }[] }>(
      "You are a senior engineer triaging a repository issue. Pick the smallest set of files a fix would have to touch — including the module that DEFINES any helper the fix would modify (for example an imported util whose signature must change), not only the file that calls it.",
      `ISSUE: ${opp.title}\n\n${tidy(opp.excerpt, 2000)}\n\nPLAN:\n${plan.steps
        .map((s, i) => `${i + 1}. ${s}`)
        .join("\n")}\n\nCANDIDATE PATHS (exact strings that exist in the repository):\n${shortlist.join(
        "\n",
      )}\n\nReturn JSON {"files":[{"path":"exact path from the list","why":"one line"}]} with 2-5 paths. Only use paths from the list.`,
      700,
      60_000,
    );
    if (pick.ok) {
      const asked = (pick.value.files ?? [])
        .map((f) => String(f.path ?? "").trim())
        .filter((p) => known.has(p));
      const dropped = (pick.value.files ?? []).length - asked.length;
      if (dropped > 0) report(`! ${dropped} selected path(s) do not exist in the repo and were ignored`);
      paths = asked;
      if (paths.length) report(`Model chose ${paths.length} file(s) to read: ${paths.join(", ")}`);
    } else {
      report(`File-selection call failed (${pick.error}) — using the ranked shortlist`);
    }
  }

  if (!paths.length) paths = shortlist.slice(0, 3);
  if (!paths.length) return [];
  return readFiles(tree.full, paths.slice(0, 5), report);
}

/** Small prose call: title, root cause, per-file change notes, manual verification. */
async function describe(
  opp: Opportunity,
  diff: string,
  paths: string[],
  feedback: string[] = [],
): Promise<{
  title?: string;
  summary?: string;
  changes?: { path: string; change: string }[];
  testing: string[];
  notes?: string;
}> {
  const res = await callJson<{
    title?: string;
    summary?: string;
    changes?: { path?: string; change?: string }[];
    testing?: string[];
    notes?: string;
  }>(
    "You are the producer agent writing the handover note for a real patch. Be factual and terse. Never claim the patch has been tested or merged.",
    `ISSUE: ${opp.title}\n${tidy(opp.excerpt, 1500)}\n\nPATCH:\n${tidy(diff, 6000)}\n\nFILES: ${paths.join(", ")}${
      feedback.length
        ? `\n\nA reviewer rejected an earlier attempt with: ${feedback.join(" | ")} — say explicitly in the summary how this diff answers that.`
        : ""
    }\n\nReturn JSON {"title":"short","summary":"root cause in 2-3 sentences, naming the real file and function involved","changes":[{"path":"file path","change":"what changed there"}],"testing":["3-5 concrete manual or unit verification steps"],"notes":"scope, risks, anything not covered"}`,
    900,
    90_000,
  );
  if (!res.ok) {
    return { testing: ["Apply the diff, run the project test suite for the touched package, then check the issue's reproduction steps."] };
  }
  return {
    title: typeof res.value.title === "string" ? res.value.title : undefined,
    summary: typeof res.value.summary === "string" ? res.value.summary : undefined,
    changes: Array.isArray(res.value.changes)
      ? res.value.changes.map((c) => ({ path: String(c.path ?? ""), change: String(c.change ?? "") })).slice(0, 8)
      : undefined,
    testing: Array.isArray(res.value.testing) ? res.value.testing.map(String).slice(0, 6) : [],
    notes: typeof res.value.notes === "string" ? res.value.notes : undefined,
  };
}

function composeBody(
  opp: Opportunity,
  tree: RepoTree,
  files: SourceFile[],
  check: { files: { path: string; added: number; removed: number; created: boolean }[]; hunks: number; problems: string[]; ok: boolean },
  prose: { summary?: string; testing: string[]; notes?: string; changes?: { path: string; change: string }[] },
  diff: string,
): string {
  const rows = check.files
    .map((f) => {
      const change = prose.changes?.find((c) => c.path === f.path)?.change ?? (f.created ? "new file" : "modified");
      return `| \`${f.path}\` | ${change} | +${f.added} / −${f.removed} |`;
    })
    .join("\n");

  return `# ${opp.title}

**Repository:** \`${tree.full}\` @ HEAD · **Issue:** ${opp.url}
**Grounding:** ${files.length} real file${files.length === 1 ? "" : "s"} read before writing · ${check.hunks} hunk${
    check.hunks === 1 ? "" : "s"
  } across ${check.files.length} file${check.files.length === 1 ? "" : "s"}
**Validation:** ${
    check.ok
      ? "every path exists at HEAD, hunk line numbers are in range, and hunk context matches the real source"
      : `flagged — ${check.problems.join("; ")}`
  }

## 1. What the issue asks for
> ${tidy(opp.excerpt, 700)}

## 2. Root cause
${prose.summary ?? "See the diff: the change is scoped to the files listed below."}

## 3. Files changed
| file | change | lines |
|------|--------|-------|
${rows}

## 4. Patch

\`\`\`diff
${diff}
\`\`\`

## 5. How to verify
${(prose.testing.length ? prose.testing : ["Apply the patch and exercise the issue's reproduction steps."])
  .map((t, i) => `${i + 1}. ${t}`)
  .join("\n")}

## 6. Handover
${prose.notes ?? "Scope is limited to the files above. Nothing was pushed, opened as a pull request, or submitted anywhere — that is your call."}

---
_Files read at \`${tree.full}\`@HEAD: ${files.map((f) => f.path).join(", ")}. The diff in the console is the deliverable; this document is the covering note._
`;
}
