import { cleanListingText } from "../server/clean.ts";

type Case = {
  name: string;
  input: string;
  keep: string[];
  drop: string[];
};

const CASES: Case[] = [
  {
    name: "docs bounty — writing the contributing guide",
    input: `If you haven't already, check out our contributing guidelines for onboarding.

### Task
Write a CONTRIBUTING.md covering local setup, coding standards and the review process. Update the existing contributing guide so a new contributor can get running in under ten minutes.

**Reward:** $300
**Deadline:** 2026-12-01`,
    keep: [
      "Write a CONTRIBUTING.md",
      "coding standards",
      "review process",
      "Update the existing contributing guide",
    ],
    drop: ["check out our contributing guidelines for onboarding", "Reward:", "Deadline:"],
  },
  {
    name: "docs bounty — read-then-rewrite phrasing",
    input: `Read the contributing guide and rewrite it for the new monorepo layout.

Before submitting this issue, search for existing issues to avoid duplicates.`,
    keep: ["Read the contributing guide and rewrite it", "monorepo layout"],
    drop: ["Before submitting this issue", "avoid duplicates"],
  },
  {
    name: "templated bug report — QA fields and preamble",
    input: `If you haven’t already, check out our [contributing guidelines](https://example.com/c) for onboarding. To join our Slack channel, fill out [this form](https://example.com/f).
___
**Version Number:** 9.5.7-3
**Reproducible in staging?:** Yes
**If this was caught during regression testing, add the test name, ID and link from BrowserStack:** https://example.com/pr/1
**Email or phone of affected tester (no customers):** test@example.com

## Action Performed:
1. Open App
2. Tap on FAB > Create expense

## Expected Result:
The "Create expense" header and the tab bar stay visible above the spinner.`,
    keep: ["Action Performed", "Create expense", "tab bar stay visible above the spinner"],
    drop: [
      "contributing guidelines",
      "join our Slack",
      "Version Number",
      "Reproducible in staging",
      "BrowserStack",
      "test@example.com",
    ],
  },
  {
    name: "bold requirement label keeps its value",
    input: `**Expected behavior:** The tab bar stays visible above the spinner.`,
    keep: ["Expected behavior: The tab bar stays visible"],
    drop: ["**"],
  },
  {
    name: "crypto bounty — spec survives, escrow furniture does not",
    input: `## Zero-Gas Solana Agent Bounty — 0.09 SOL

- **Escrow Vault:** \`6cXR7EkUHAn4VWjEkS4ywnxu7m5zZ26EsVaRLixnpvXN\`
- **Live Board:** https://example.com/yard?t=24

### Clean-Room Specification
Implement a standalone Rust library (\`probe_ctrl\`) with no network calls, plus tests.`,
    keep: ["Clean-Room Specification", "Implement a standalone Rust library", "no network calls"],
    drop: ["Escrow Vault", "Live Board", "6cXR7EkUHAn"],
  },
];

let failures = 0;

for (const testCase of CASES) {
  const cleaned = cleanListingText(testCase.input);
  const missing = testCase.keep.filter((needle) => !cleaned.toLowerCase().includes(needle.toLowerCase()));
  const leaked = testCase.drop.filter((needle) => cleaned.toLowerCase().includes(needle.toLowerCase()));
  const ok = !missing.length && !leaked.length;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${testCase.name}`);
  if (missing.length) console.log(`      missing: ${missing.map((m) => JSON.stringify(m)).join(", ")}`);
  if (leaked.length) console.log(`      leaked:  ${leaked.map((m) => JSON.stringify(m)).join(", ")}`);
  if (!ok) console.log(`      output:  ${JSON.stringify(cleaned.slice(0, 320))}`);
}

console.log(`\n${CASES.length - failures}/${CASES.length} cases passed`);
process.exit(failures ? 1 : 0);
