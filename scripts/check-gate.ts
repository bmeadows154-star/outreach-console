/**
 * Proves the review gate and the empty-patch guard behave, with no model call and
 * no network: a rejected patch cannot be recorded as a pass, and a diff with no
 * file or no hunk is never treated as a patch.
 *
 *   npm run check:gate
 */
import { PASS_SCORE, enforceGate, patchIsUsable } from "../server/gate.ts";
import { validatePatch } from "../server/repo.ts";
import type { Review } from "../shared/types.ts";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "✓" : "✕"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

const tree = {
  full: "fake/repo",
  ref: "HEAD",
  paths: ["src/x.ts"],
  sizeOf: new Map([["src/x.ts", 40]]),
};
const source = [{ path: "src/x.ts", content: "export const x = 1;\n", bytes: 20 }];
const base: Review = { pass: true, score: 95, issues: [], engine: "model" };

/* 1 — a 0-file diff is never a patch */
const empty = validatePatch("", tree, source);
check("empty diff → validator finds no file", empty.files.length === 0, `${empty.files.length} file(s)`);
check("empty diff → not a usable patch", !patchIsUsable(empty));

const prose = validatePatch("Here is a summary of the change.\nNo diff, sorry.", tree, source);
check("prose instead of a diff → not a usable patch", !patchIsUsable(prose), `${prose.files.length} file(s)`);

const real = validatePatch(
  [
    "diff --git a/src/x.ts b/src/x.ts",
    "--- a/src/x.ts",
    "+++ b/src/x.ts",
    "@@ -1 +1 @@",
    "-export const x = 1;",
    "+export const x = 2;",
    "",
  ].join("\n"),
  tree,
  source,
);
check("1-file / 1-hunk diff → usable", patchIsUsable(real), `${real.files.length} file(s), ${real.hunks} hunk(s)`);
check("no patch at all → not usable", !patchIsUsable(undefined));
check("files but no hunks → not usable", !patchIsUsable({ files: [{ path: "src/x.ts" }], hunks: 0 }));
check("hunks but no files → not usable", !patchIsUsable({ files: [], hunks: 2 }));

/* 2 — a model "pass" cannot survive an automatic flag */
const flagged = enforceGate({ ...base, score: 95 }, ["translate('a.b') is not defined in en.ts"]);
check("95/100 pass + one flag → rejected", !flagged.pass);
check("flagged score capped under the pass line", flagged.score === PASS_SCORE - 1, `${flagged.score}/100`);
check(
  "flag merged into the issues the rework pass receives",
  flagged.issues.some((i) => i.includes("not defined")),
);

/* 3 — an unflagged passing review still passes */
const clean = enforceGate({ ...base, score: 88 }, []);
check("88/100 pass, no flags → still a pass", clean.pass && clean.score === 88, `${clean.score}/100`);

/* 4 — a "pass" under the pass line is a rejection anyway */
const low = enforceGate({ ...base, score: 65 }, []);
check("65/100 'pass' → rejected", !low.pass, `${low.score}/100`);
check("65/100 keeps its score", low.score === 65);

/* 5 — a genuine rejection is never raised by the gate */
const rejected = enforceGate(
  { pass: false, score: 40, issues: ["wrong line numbers"], engine: "model" },
  ["a flag"],
);
check("40/100 reject + flag → still rejected at 40", !rejected.pass && rejected.score === 40, `${rejected.score}/100`);
check("issues deduplicated", new Set(rejected.issues).size === rejected.issues.length);

/* 6 — a heuristic or template verdict cannot pass a patch */
const heuristicPatch = enforceGate(
  { pass: true, score: 96, issues: [], engine: "heuristic" },
  [],
  { scope: { patch: true } },
);
check("heuristic 'pass' on a patch → rejected", !heuristicPatch.pass);
check(
  "heuristic patch verdict capped under the pass line",
  heuristicPatch.score === PASS_SCORE - 1,
  `${heuristicPatch.score}/100`,
);
check(
  "heuristic patch rejection says why",
  heuristicPatch.issues.some((i) => /only pass a model review/.test(i)),
);

const bodyOnly = enforceGate(
  { pass: true, score: 92, issues: [], engine: "model" },
  [],
  { scope: { patch: true, patchReviewed: false } },
);
check("model review of the text only, patch never read → rejected", !bodyOnly.pass);

const modelPatch = enforceGate(
  { pass: true, score: 92, issues: [], engine: "model" },
  [],
  { scope: { patch: true, patchReviewed: true } },
);
check("model review of the diff itself, clean → passes", modelPatch.pass && modelPatch.score === 92);

const flagOnly = enforceGate(
  { pass: true, score: 96, issues: [], engine: "heuristic" },
  [],
  { scope: { patch: true, patchReviewed: true } },
);
check("the reviewed-diff flag alone cannot lift a non-model review", !flagOnly.pass);

/* 6b — a template scaffold is never invoice-ready, whatever the structural check says */
const scaffold = enforceGate(
  {
    pass: true,
    score: 91,
    issues: ["Produced by the template engine — substantive writing still required (set OPENAI_API_KEY)."],
    engine: "heuristic",
  },
  [],
  { scope: { patch: false, templateDrafted: true } },
);
check("template scaffold 'pass' → rejected", !scaffold.pass);
check("scaffold score capped under the pass line", scaffold.score === PASS_SCORE - 1, `${scaffold.score}/100`);
check(
  "scaffold rejection names the cause",
  scaffold.issues.some((i) => /template engine wrote this scaffold/.test(i)),
);

const modelBody = enforceGate({ pass: true, score: 88, issues: [], engine: "model" }, [], {
  scope: { patch: false },
});
check("model-written draft with no patch still invoices", modelBody.pass, `${modelBody.score}/100`);

/* 7 — a body-only deliverable can still pass without a model (the no-key flow) */
const templateDraft = enforceGate(
  { pass: true, score: 91, issues: [], engine: "heuristic" },
  [],
  { scope: { patch: false } },
);
check("heuristic review of a body-only draft still passes", templateDraft.pass);

/* 8 — no patch in the deliverable, no patch rule */
const noScope = enforceGate({ pass: true, score: 91, issues: [], engine: "heuristic" }, []);
check("default scope keeps the body-only demo path alive", noScope.pass);

/* 9 — rework feedback stays focused */
const many = enforceGate(
  { ...base, issues: Array.from({ length: 9 }, (_, i) => `issue ${i}`) },
  ["flag"],
);
check("issues capped at 8", many.issues.length === 8, `${many.issues.length}`);

console.log(
  `\n${failures ? `✕ ${failures} gate check(s) failed` : "✓ review gate, engine rule and empty-patch guard behave"}`,
);
process.exit(failures ? 1 : 0);
