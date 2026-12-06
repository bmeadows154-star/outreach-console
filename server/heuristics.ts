import type { Analysis, Deliverable, Plan, RepoSignals, Review, SourceId, Trust } from "../shared/types.ts";
import { clamp, round, tidy } from "./util.ts";

const AUTOMATABLE: { re: RegExp; label: string; weight: number }[] = [
  { re: /\bdoc(umentation|s)?\b/i, label: "documentation", weight: 14 },
  { re: /\breadme\b/i, label: "README writing", weight: 12 },
  { re: /\bunit tests?\b|\btest coverage\b|\btests?\b/i, label: "test coverage", weight: 13 },
  { re: /\b(scrap(e|er|ing)|crawler)\b/i, label: "scraping / ETL", weight: 16 },
  { re: /\b(data entry|transcri(be|ption)|clean(ing)? data)\b/i, label: "data handling", weight: 14 },
  { re: /\b(translat(e|ion)|locali[sz]ation)\b/i, label: "translation", weight: 12 },
  { re: /\b(summari[sz]e|summary|digest)\b/i, label: "summarisation", weight: 12 },
  { re: /\b(proofread|copy ?edit|copywriting|blog post|article)\b/i, label: "writing / editing", weight: 12 },
  { re: /\b(landing page|css|tailwind|frontend polish|responsive)\b/i, label: "front-end build", weight: 12 },
  { re: /\b(refactor|migrat(e|ion)|upgrade dependencies?|lint)\b/i, label: "refactor", weight: 10 },
  { re: /\bbug\b|\bfix\b|\bpatch\b|\bregression\b/i, label: "bug fixing", weight: 10 },
  { re: /\b(api integration|webhook|sdk|cli)\b/i, label: "integration", weight: 10 },
  { re: /\b(spreadsheet|excel|google sheets?|csv)\b/i, label: "spreadsheets", weight: 11 },
  { re: /\b(seo|meta tags|sitemap)\b/i, label: "SEO pass", weight: 9 },
  { re: /\b(schema|openapi|swagger)\b/i, label: "spec work", weight: 9 },
];

const BLOCKERS: { re: RegExp; label: string; weight: number }[] = [
  { re: /\bon[- ]?site\b|\bin[- ]office\b|\bphysical(ly)?\b/i, label: "requires physical presence", weight: 40 },
  { re: /\bvideo call (required|mandatory)\b|\bmust be (available )?on ?calls?\b/i, label: "live calls required", weight: 18 },
  { re: /\b(penetration test|security audit|pentest)\b/i, label: "security attestation", weight: 30 },
  { re: /\b(legal advice|attorney|notari[sz]|court filing)\b/i, label: "licensed legal work", weight: 45 },
  { re: /\b(CPA|tax (return|filing)|bookkeep)/i, label: "licensed accounting", weight: 40 },
  { re: /\b(clinical|medical (advice|device)|diagnos)/i, label: "regulated medical work", weight: 45 },
  { re: /\b(sales calls?|cold call|close deals?|quota)\b/i, label: "live sales", weight: 22 },
  { re: /\b(warehouse|shipping|deliver(y|ies) in person|drive)\b/i, label: "logistics", weight: 40 },
  { re: /\b(team of \d+|hire \d+ (devs|people)|full[- ]time only)\b/i, label: "staffing, not a task", weight: 20 },
  { re: /\b(equity only|revenue share only|unpaid|for exposure)\b/i, label: "no cash compensation", weight: 34 },
  {
    re: /\b(full[- ]?time|permanent (role|position)|per year|\/yr\b|annual salary|base salary|401\(?k\)?|health insurance|paid time off)\b/i,
    label: "employment contract, not a scoped task",
    weight: 44,
  },
];

const RISK_WORDS: { re: RegExp; label: string; weight: number }[] = [
  { re: /\b(telegram|whatsapp)\b/i, label: "off-platform contact channel", weight: 14 },
  { re: /\b(crypto|token|wallet|USDT|airdrop)\b/i, label: "crypto payment / token scheme", weight: 16 },
  { re: /\b(upfront (payment|fee)|pay (a )?fee|deposit first)\b/i, label: "asks the worker to pay first", weight: 42 },
  { re: /\b(urgent|ASAP|immediately|today only)\b/i, label: "urgency pressure", weight: 8 },
  { re: /\b(NDA before (details|scope))\b/i, label: "scope hidden behind NDA", weight: 10 },
];

const SOURCE_RISK: Record<SourceId, { value: number; note: string }> = {
  github: { value: 26, note: "issue-tracker bounty; payout history is public" },
  hn: { value: 52, note: "informal comment thread; no escrow" },
};

export function scanText(text: string) {
  const skills: string[] = [];
  let auto = 0;
  for (const k of AUTOMATABLE) {
    if (k.re.test(text)) {
      auto += k.weight;
      if (!skills.includes(k.label)) skills.push(k.label);
    }
  }
  const blockers: string[] = [];
  let blockPenalty = 0;
  for (const b of BLOCKERS) {
    if (b.re.test(text)) {
      blockPenalty += b.weight;
      blockers.push(b.label);
    }
  }
  const redFlags: string[] = [];
  let riskPenalty = 0;
  for (const r of RISK_WORDS) {
    if (r.re.test(text)) {
      riskPenalty += r.weight;
      redFlags.push(r.label);
    }
  }
  return { auto, blockPenalty, blockers, redFlags, riskPenalty, skills };
}

const MIRROR_NOTICE =
  /automated .{0,40}mirror|manual pull requests from human engineers are not reviewed|this (issue|repository) is a (mirror|test fixture|demo)/i;
/** Bait patterns: asking for wallet access or claiming an escrow wallet is a scam vector. */
const WALLET_BAIT = /\b(escrow wallet|seed phrase|private key|connect your wallet|approve the transaction)\b/i;
/** Crypto-denominated rewards are real but cannot be verified into a USD payout. */
const CRYPTO_DENOMINATED = /\b(USDC|USDT|XTZ|SOL|BTC|ETH|sats?|0x[a-f0-9]{16,})\b/i;

/**
 * Scores how likely a repository is real, maintained work rather than a bait
 * repo spun up to attract agents. Bait repos are typically days old, carry no
 * code, and advertise payouts in USDC or escrow wallets.
 */
export function trustFromRepo(repo: RepoSignals | undefined, text: string): Trust | undefined {
  if (!repo) return undefined;
  let score = 50;
  const notes: string[] = [];
  const blockers: string[] = [];

  const ageDays = repo.createdAt ? (Date.now() - Date.parse(repo.createdAt)) / 86_400_000 : 0;
  if (ageDays >= 0 && ageDays < 14) {
    score -= 30;
    notes.push(`repository is only ${Math.max(0, Math.round(ageDays))} day(s) old`);
  } else if (ageDays < 90) {
    score -= 10;
  }

  if (repo.stars >= 50) score += 25;
  else if (repo.stars >= 5) score += 12;
  else notes.push("repository has no stars");

  if (!repo.language) {
    score -= 15;
    notes.push("repository contains no recognised code");
  }
  if (repo.archived) {
    score -= 20;
    notes.push("repository is archived");
  }
  if (MIRROR_NOTICE.test(text)) {
    score -= 40;
    notes.push("issue states it is an automated mirror/test fixture");
    blockers.push("automated mirror or test fixture, not real work");
  }
  if (WALLET_BAIT.test(text)) {
    score -= 40;
    notes.push("wallet/escrow access is requested");
    blockers.push("asks for wallet access — scam pattern");
  } else if (CRYPTO_DENOMINATED.test(text)) {
    score -= 15;
    notes.push("crypto-denominated payout, not USD");
  }

  return { score: clamp(Math.round(score), 0, 100), notes, blockers };
}

export function valueFromPayout(payout: number | undefined): number {
  if (!payout || payout <= 0) return 34;
  return clamp(round(20 + 24 * Math.log10(1 + payout)), 20, 98);
}

export function heuristicAnalysis(input: {
  title: string;
  excerpt: string;
  tags: string[];
  payoutHintUsd?: number;
  source: SourceId;
}): Analysis {
  const text = `${input.title} ${input.excerpt} ${input.tags.join(" ")}`;
  const { auto, blockPenalty, blockers, redFlags, riskPenalty, skills } = scanText(text);

  // A figure that large is annual compensation or a whole-project budget, not the fee for
  // one scoped task — treat it as an employment signal rather than a jackpot.
  let annualPenalty = 0;
  if ((input.payoutHintUsd ?? 0) > 30_000) {
    annualPenalty = 44;
    blockers.push("payout looks like annual compensation, not a task fee");
  }
  const hardBlock = blockPenalty + annualPenalty;

  const automatable = clamp(round(38 + auto - blockPenalty), 3, 97);
  const value = valueFromPayout(input.payoutHintUsd);
  const hours = clamp(round(automatable >= 70 ? 2 + (100 - automatable) / 12 : 6 + (100 - automatable) / 8), 1, 80);
  const effort = clamp(round(hours * 3.2), 5, 96);
  const risk = clamp(round(SOURCE_RISK[input.source].value + riskPenalty), 5, 95);

  const composite = clamp(
    round(0.5 * automatable + 0.32 * value + 0.18 * (100 - risk) - 0.1 * effort),
  );
  // A hard blocker (employment posting, licensed work, no cash) rejects regardless of how
  // attractive the headline number looks — an agent chain cannot take a salaried job.
  const verdict: Analysis["verdict"] =
    hardBlock >= 40
      ? "reject"
      : composite >= 62 && automatable >= 58
        ? "pursue"
        : composite >= 44
          ? "watch"
          : "reject";

  const parts: string[] = [];
  if (hardBlock >= 40) parts.push("Hard blocker — this is not a task an agent chain can deliver.");
  parts.push(
    `${automatable >= 70 ? "High" : automatable >= 45 ? "Partial" : "Low"} machine-fit: ${
      skills.length ? `the work is mostly ${skills.slice(0, 3).join(", ")}` : "no clearly automatable deliverable found"
    }.`,
  );
  if (input.payoutHintUsd) parts.push(`Listing advertises about $${input.payoutHintUsd} for roughly ${hours}h of work.`);
  else parts.push("No explicit price in the listing, so value is inferred from the work described.");
  if (blockers.length) parts.push(`Blocked by: ${blockers.join("; ")}.`);
  parts.push(`Platform risk — ${SOURCE_RISK[input.source].note}.`);
  if (!redFlags.length) parts.push("No payment-scheme red flags in the text.");

  return {
    automatable,
    value,
    effort,
    risk,
    composite,
    verdict,
    rationale: parts.join(" "),
    estHours: hours,
    estPayoutUsd: input.payoutHintUsd ?? clamp(round(hours * 55), 60, 4000),
    skills,
    redFlags,
    engine: "heuristic",
  };
}

export function heuristicPlan(title: string, analysis: Analysis, skills: string[]): Plan {
  const focus = skills.length ? skills : ["the stated deliverable"];
  return {
    objective: `Deliver a review-ready package for "${tidy(title, 90)}" that a human can forward without rewriting.`,
    steps: [
      "Re-read the listing and extract every explicit acceptance requirement.",
      `Produce the core artefact covering ${focus.slice(0, 3).join(", ")}.`,
      "Self-check the artefact against each requirement and record the evidence.",
      "Write a short handover note: what was done, what was assumed, what is out of scope.",
      "Prepare the price, timeline and payment terms for the client.",
    ],
    roster: [
      { role: "analyst", job: "Confirm the task is worth doing and the payout is real." },
      { role: "planner", job: "Turn requirements into an ordered work breakdown." },
      { role: "producer", job: `Draft the deliverable: ${focus.slice(0, 2).join(" + ")}.` },
      { role: "reviewer", job: "Check the draft against acceptance criteria; flag placeholders." },
      { role: "closer", job: "Write the proposal and the invoice line." },
    ],
    acceptance: [
      "Every requirement named in the listing is addressed in the draft.",
      "No TODO / lorem / <placeholder> text remains.",
      "Handover note fits on one screen.",
      `Estimate stays inside ${analysis.estHours}h of effort.`,
    ],
  };
}

export function templateDeliverable(input: {
  title: string;
  org: string;
  source: SourceId;
  url: string;
  excerpt: string;
  plan: Plan;
  analysis: Analysis;
}): Deliverable {
  const { plan, analysis } = input;
  const rows = plan.steps
    .map((s, i) => `| ${i + 1} | ${s} | ${plan.roster[Math.min(i, plan.roster.length - 1)].role} | ${Math.max(1, Math.round(analysis.estHours / plan.steps.length))}h |`)
    .join("\n");

  const body = `# ${input.title}

**Source:** ${input.source} · **Posted by:** ${input.org} · **Listing:** ${input.url}

## 1. Requirement as written
> ${tidy(input.excerpt, 520)}

## 2. What this package contains
${plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}

## 3. Work breakdown
| # | Step | Owner | Est. |
|---|------|-------|------|
${rows}

## 4. Acceptance checklist
${plan.acceptance.map((a) => `- [ ] ${a}`).join("\n")}

## 5. Assumptions and exclusions
- Effort assumes the listing text is complete and no private spec exists behind an NDA.
- One revision round is included; anything beyond the listed scope is quoted separately.
- No credential, infrastructure or paid third-party service is required to produce the artefact.
- Payment is due on acceptance, to the account shown on the invoice.

## 6. Handover note

> Prepared for ${input.org}. Everything above is driven by the public listing; nothing was submitted anywhere.
> A human must review this draft before it leaves the building.

_Engine: template (no model key configured). Add OPENAI_API_KEY to have the producer agent write the real artefact instead of this scaffold._`;

  return { title: `${input.title} — delivery pack`, body, engine: "template" };
}

export function templateReview(deliverable: Deliverable, plan: Plan): Review {
  const body = deliverable.body;
  const issues: string[] = [];
  if (body.length < 600) issues.push("Draft is shorter than a reviewer would like for a paid deliverable.");
  if (/\b(TODO|TBD|lorem ipsum|<placeholder>|\[insert)\b/i.test(body)) issues.push("Draft still contains placeholder text.");
  for (const step of plan.steps) {
    const key = step.toLowerCase().split(" ").slice(0, 3).join(" ");
    if (key && !body.toLowerCase().includes(key)) {
      issues.push(`Work-breakdown step may not be reflected in the draft: "${tidy(step, 60)}"`);
    }
  }
  if (!/acceptance/i.test(body)) issues.push("No acceptance criteria section found.");
  if (deliverable.engine === "template") issues.push("Produced by the template engine — substantive writing still required (set OPENAI_API_KEY).");
  const score = clamp(100 - issues.length * 9, 20, 96);
  // The template note is an issue like any other: the gate refuses a scaffold outright,
  // so this check never has to special-case its own provenance line to let one through.
  return { pass: issues.length === 0, score, issues, engine: "heuristic" };
}

export function templateProposal(input: {
  title: string;
  excerpt: string;
  org: string;
  url: string;
  analysis: Analysis;
  plan: Plan;
}): { subject: string; body: string; priceUsd: number; terms: string[] } {
  const days = Math.max(1, Math.ceil(input.analysis.estHours / 5));
  const price = input.analysis.estPayoutUsd;
  return {
    subject: `Re: ${tidy(input.title, 80)}`,
    body: `Hi ${input.org} team,

I read your listing — ${input.url} — and I can take this on end to end.

How I would approach it:
${input.plan.steps.slice(0, 4).map((s, i) => `${i + 1}. ${s}`).join("\n")}

What you receive:
- The finished artefact, checked against each requirement above.
- A one-page handover note covering what changed, assumptions and anything out of scope.

Timeline: ${days} working day${days > 1 ? "s" : ""} from go-ahead.
Price: $${price} fixed, invoiced on acceptance. No upfront payment needed.

Happy to answer anything before you decide.

Best regards,
[your name]

---
Drafted by the closer agent. Review and edit before sending — this console never messages anyone on your behalf.`,
    priceUsd: price,
    terms: [
      `Fixed price $${price}, invoiced on acceptance`,
      `${days}-day delivery window from go-ahead`,
      "One revision round included",
      `Paid to ${"{{payment handle}}"} — set it in Settings`,
    ],
  };
}
