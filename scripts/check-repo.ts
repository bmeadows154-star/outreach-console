/**
 * Proves the producer's repo reader and diff validator work, without spending a
 * model call: it ranks files for a real issue, reads a few, then checks the
 * validator accepts a diff built from the real source and rejects a fake one.
 *
 *   npm run check:repo -- https://github.com/owner/repo/issues/123
 */
import {
  candidatePaths,
  parseGithubListing,
  readFiles,
  readRepoTree,
  validatePatch,
} from "../server/repo.ts";

const url = process.argv[2] ?? "https://github.com/Expensify/App/issues/106265";
const listingText =
  process.argv[3] ??
  "Bill - System message does not match when copied. Steps: open a bill report, add a system message, copy it, paste elsewhere and the text differs from the screenshot.";

const parsed = parseGithubListing(url);
if (!parsed) {
  console.error(`not a GitHub issue url: ${url}`);
  process.exit(1);
}

const log = (m: string) => console.log(`  ${m}`);
console.log(`issue: ${url}`);
console.log(`repo:  ${parsed.full}`);

const tree = await readRepoTree(parsed.full, log);
if (!tree) {
  console.error("could not read the repository tree");
  process.exit(1);
}
console.log(`\n1. tree: ${tree.paths.length} readable source files at HEAD`);

const shortlist = candidatePaths(tree, listingText, 90);
console.log(`2. ranked ${shortlist.length} candidates; top 8:`);
shortlist.slice(0, 8).forEach((p, i) => console.log(`   ${String(i + 1).padStart(2)}. ${p}`));

const files = await readFiles(parsed.full, shortlist.slice(0, 3), log, 4000, 9000);
console.log(`3. read ${files.length} real file(s): ${files.map((f) => `${f.path} (${f.bytes}B)`).join(", ")}`);
if (!files.length) {
  console.error("no file could be read");
  process.exit(1);
}

/* ---- build a diff that genuinely applies, straight from the real source ---- */

const target = files[0];
const lines = target.content.split("\n");
const idx = Math.min(20, Math.max(0, lines.length - 5));
const start = Math.max(0, idx - 3);
const end = Math.min(lines.length, idx + 4);
const body = [
  ...lines.slice(start, idx).map((l) => ` ${l}`),
  `-${lines[idx]}`,
  `+${lines[idx]} // reviewer self-check marker`,
  ...lines.slice(idx + 1, end).map((l) => ` ${l}`),
];
const hunkStart = start + 1;
const realPatch = [
  `diff --git a/${target.path} b/${target.path}`,
  `--- a/${target.path}`,
  `+++ b/${target.path}`,
  `@@ -${hunkStart},${end - start} +${hunkStart},${end - start} @@`,
  ...body,
  "",
].join("\n");

const good = validatePatch(realPatch, tree, files);
console.log(`\n4. real diff against ${target.path} → ${good.ok ? "PASS" : "FAIL"} (${good.hunks} hunk, ${good.files.length} file)`);
for (const p of good.problems) console.log(`   ! ${p}`);

/* ---- a plausible-but-invented diff must be rejected ---- */

const fakePatch = [
  `diff --git a/src/does/not/Exist.tsx b/src/does/not/Exist.tsx`,
  `--- a/src/does/not/Exist.tsx`,
  `+++ b/src/does/not/Exist.tsx`,
  `@@ -10,6 +10,7 @@`,
  ` function placeHolder() {`,
  `   const madeUpValue = computeSomethingThatDoesNotExist();`,
  `+  return madeUpValue;`,
  ` }`,
  "",
].join("\n");

const bad = validatePatch(fakePatch, tree, files);
console.log(`\n5. invented diff → ${bad.ok ? "WRONGLY PASSED" : "correctly rejected"} (${bad.problems.length} problem(s))`);
for (const p of bad.problems) console.log(`   · ${p}`);

/* ---- a call site that gains an argument the callee rejects must be caught ---- */

const fakeTree = { full: "fake/repo", ref: "HEAD", paths: ["src/x.ts"], sizeOf: new Map([["src/x.ts", 300]]) };
const fakeFile = {
  path: "src/x.ts",
  bytes: 300,
  content: [
    "export function helper(a: number) {",
    "    return a;",
    "}",
    "",
    "export function use() {",
    "    return helper(1);",
    "}",
  ].join("\n"),
};
const arityPatch = [
  `diff --git a/src/x.ts b/src/x.ts`,
  `--- a/src/x.ts`,
  `+++ b/src/x.ts`,
  `@@ -5,3 +5,3 @@`,
  ` export function use() {`,
  `-    return helper(1);`,
  `+    return helper(1, 2);`,
  ` }`,
  "",
].join("\n");
const arity = validatePatch(arityPatch, fakeTree, [fakeFile]);
const arityCaught = arity.problems.some((p) => p.includes("helper() is called with 2 argument"));
console.log(`\n6. call with an extra argument the callee does not accept → ${arityCaught ? "caught" : "MISSED"}`);
if (!arityCaught) for (const p of arity.problems) console.log(`   · ${p}`);

/* ---- the loose header style models emit must be normalised, not rejected ---- */

const loosePatch = [
  `--- src/x.ts`,
  `+++ src/x.ts`,
  `@@ -5,3 +5,3 @@`,
  ` export function use() {`,
  `-    return helper(1);`,
  `+    return helper(2);`,
  ` }`,
  "",
].join("\n");
const loose = validatePatch(loosePatch, fakeTree, [fakeFile]);
console.log(`\n7. diff without a/ b/ prefixes → ${loose.ok ? "accepted and normalised" : "rejected"} (${loose.hunks} hunk)`);
for (const p of loose.problems) console.log(`   · ${p}`);

const pass = good.ok && !bad.ok && arityCaught && loose.ok;
console.log(`\n${pass ? "✓ repo reader and diff validator behave" : "✕ repo reader / validator check failed"}`);
process.exit(pass ? 0 : 1);
