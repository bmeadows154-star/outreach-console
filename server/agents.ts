import type {
  AgentRole,
  AgentRun,
  Analysis,
  Deliverable,
  Opportunity,
  Plan,
  Proposal,
  Review,
  SourceId,
} from "../shared/types.ts";
import { enforceGate, patchIsUsable } from "./gate.ts";
import {
  heuristicAnalysis,
  heuristicPlan,
  templateDeliverable,
  templateProposal,
  templateReview,
  trustFromRepo,
  valueFromPayout,
} from "./heuristics.ts";
import { callJson, hasKey, status as modelStatus } from "./llm.ts";
import { produceFromRepo } from "./producer.ts";
import { parseGithubListing, readFiles } from "./repo.ts";
import { SOURCE_META, scoutAll } from "./sources.ts";
import {
  addOpportunity,
  broadcast,
  findOpp,
  getState,
  logActivity,
  mutate,
  nextInvoiceNumber,
} from "./store.ts";
import { clamp, nowIso, parseMoney, round, sleep, tidy, uid } from "./util.ts";

const running = new Set<string>();
let scoutRunning = false;

export function isBusy(id: string) {
  return running.has(id);
}

export function scoutBusy() {
  return scoutRunning;
}

const ROLE_LABEL: Record<AgentRole, string> = {
  analyst: "Analyst",
  planner: "Planner",
  producer: "Producer",
  reviewer: "Reviewer",
  closer: "Closer",
};

function beginRun(opp: Opportunity, role: AgentRole): AgentRun {
  const run: AgentRun = {
    id: uid("run"),
    role,
    status: "running",
    startedAt: nowIso(),
    logs: [],
    engine: hasKey() && modelStatus() !== "unavailable" ? "model" : "heuristic",
  };
  opp.runs.push(run);
  opp.running = true;
  return run;
}

function say(opp: Opportunity, run: AgentRun, msg: string) {
  run.logs.push({ t: nowIso(), msg });
  if (run.logs.length > 80) run.logs.splice(0, run.logs.length - 80);
  mutate(() => {
    const live = findOpp(opp.id);
    if (live) live.running = true;
  });
}

function finishRun(opp: Opportunity, run: AgentRun, summary: string, failed = false) {
  run.status = failed ? "failed" : "done";
  run.finishedAt = nowIso();
  run.summary = summary;
  opp.running = false;
  logActivity(failed ? "error" : "agent", `${ROLE_LABEL[run.role]} · ${tidy(opp.title, 56)} — ${summary}`, opp.id);
}

const SYSTEM = `You are one specialist agent inside an autonomous revenue-operations pipeline. You are precise, commercial and honest. Never invent facts about the client beyond the listing text. Never claim money has been received. Never produce spam, misrepresentation or work that requires a licence the operator does not have. Reply with a single JSON object only, no prose, no markdown fence.`;

function listingBrief(opp: Opportunity): string {
  return `SOURCE: ${SOURCE_META[opp.source].label}
URL: ${opp.url}
ORG / AUTHOR: ${opp.org}
TITLE: ${opp.title}
POSTED: ${opp.postedAt ?? "unknown"}
ADVERTISED PAYOUT: ${opp.payoutHintUsd ? `$${opp.payoutHintUsd}` : "not stated"}
TAGS: ${opp.tags.join(", ") || "none"}
LISTING TEXT:
${opp.excerpt}`;
}

/* ------------------------------------------------------------------ analyst */

async function analystStage(opp: Opportunity, force: boolean) {
  const run = beginRun(opp, "analyst");
  say(opp, run, `Reading listing from ${SOURCE_META[opp.source].label}`);
  say(opp, run, "Extracting explicit requirements and any stated price…");

  const price = opp.payoutHintUsd ?? parseMoney(opp.excerpt);
  let analysis: Analysis | null = null;

  if (run.engine === "model") {
    say(opp, run, "Scoring machine-fit, effort and payout risk with the model…");
    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `Score this listing for an AI-run delivery pipeline.

${listingBrief(opp)}

Return JSON:
{"automatable":0-100,"value":0-100,"effort":0-100,"risk":0-100,"estHours":number,"estPayoutUsd":number,"verdict":"pursue"|"watch"|"reject","rationale":"3-5 sentences, concrete","skills":["short skill labels"],"redFlags":["payment or legitimacy concerns"]}

Rules: automatable = how much of the deliverable an AI agent could genuinely produce without a human licence, physical presence or live calls. risk = likelihood the operator does unpaid work (no escrow, asks for a fee, off-platform contact). estPayoutUsd = advertised price if present, otherwise a defensible market price. Be harsh about work that is really a job, not a task.`,
      900,
    );
    if (res.ok) {
      const v = res.value;
      const automatable = clamp(round(Number(v.automatable) || 0));
      const value = clamp(round(Number(v.value) || valueFromPayout(price)));
      const effort = clamp(round(Number(v.effort) || 50));
      const risk = clamp(round(Number(v.risk) || 40));
      const verdict: Analysis["verdict"] =
        v.verdict === "pursue" || v.verdict === "watch" || v.verdict === "reject" ? v.verdict : "watch";
      analysis = {
        automatable,
        value,
        effort,
        risk,
        composite: clamp(round(0.5 * automatable + 0.32 * value + 0.18 * (100 - risk) - 0.1 * effort)),
        verdict,
        rationale: typeof v.rationale === "string" ? v.rationale : "Model returned no rationale.",
        estHours: clamp(round(Number(v.estHours) || 4), 1, 200),
        estPayoutUsd: clamp(round(Number(v.estPayoutUsd) || price || 100), 20, 100_000),
        skills: Array.isArray(v.skills) ? v.skills.map(String).slice(0, 8) : [],
        redFlags: Array.isArray(v.redFlags) ? v.redFlags.map(String).slice(0, 6) : [],
        engine: "model",
      };
      say(opp, run, `Model verdict: ${verdict} (composite ${analysis.composite}/100)`);
    } else {
      say(opp, run, `Model unavailable (${res.error}) — falling back to the heuristic scorer`);
    }
  }

  if (!analysis) {
    say(opp, run, "Matching the listing against automatable work patterns…");
    analysis = heuristicAnalysis({
      title: opp.title,
      excerpt: opp.excerpt,
      tags: opp.tags,
      payoutHintUsd: price,
      source: opp.source,
    });
    say(opp, run, `Heuristic verdict: ${analysis.verdict} (composite ${analysis.composite}/100)`);
  }

  const settings = getState().settings;
  let verdict = analysis.verdict;
  if (analysis.estPayoutUsd < settings.minPayoutUsd) {
    verdict = "reject";
    analysis.rationale += ` Rejected: estimated payout is under the $${settings.minPayoutUsd} floor.`;
    say(opp, run, `Below the $${settings.minPayoutUsd} payout floor — rejected`);
  }
  if (analysis.estPayoutUsd > 30_000 && verdict === "pursue") {
    verdict = "watch";
    analysis.rationale += " The fee is far above a single-task scope, which usually means annual pay or a whole project — held for manual verification.";
    say(opp, run, "Fee above the $30k single-task ceiling — held for manual review");
  }
  if (analysis.risk >= 80) {
    say(opp, run, "High payment risk — flagged for manual verification rather than auto-dispatch");
  }

  // A GitHub listing whose repo could not be checked (rate limit, cap) must not
  // auto-dispatch. Unknown is not the same as good.
  if (!opp.trust && opp.source === "github" && verdict === "pursue") {
    verdict = "watch";
    analysis.rationale += " Repository could not be verified, so this is held for manual review rather than dispatched.";
    analysis.redFlags = [...new Set([...analysis.redFlags, "repository not verified"])].slice(0, 8);
    say(opp, run, "Repository unverified — held for manual review");
  }

  // Hard gates, not overridable by manual dispatch: an automated mirror/test
  // fixture, wallet bait, or a repo too new and empty to be real work.
  if (opp.trust?.blockers.length) {
    verdict = "reject";
    analysis.rationale = `Blocked — ${opp.trust.blockers.join("; ")}. ${analysis.rationale}`;
    say(opp, run, `Blocked: ${opp.trust.blockers[0]}`);
  } else if (opp.trust && opp.trust.score < 25) {
    verdict = "reject";
    analysis.rationale = `Repository trust ${opp.trust.score}/100 — ${opp.trust.notes.join("; ")}. This is very likely a bait listing. ${analysis.rationale}`;
    say(opp, run, `Repo trust ${opp.trust.score}/100 — rejected as likely bait`);
  } else if (opp.trust?.notes.some((n) => n.includes("crypto-denominated")) && verdict === "pursue") {
    verdict = "watch";
    analysis.rationale += " Payout is denominated in crypto, which cannot be verified into a USD invoice — held for a manual decision.";
    say(opp, run, "Crypto-denominated payout — held rather than invoiced");
  }
  if (opp.trust) {
    analysis.redFlags = [...new Set([...analysis.redFlags, ...opp.trust.notes])].slice(0, 8);
  }

  analysis.verdict = verdict;
  mutate(() => {
    const live = findOpp(opp.id);
    if (!live) return;
    live.analysis = analysis!;
    live.status = verdict === "reject" ? "rejected" : "qualified";
    live.rejectReason = verdict === "reject" ? analysis!.rationale : undefined;
  });

  // Autopilot only proceeds on a clear "pursue". A "watch" listing waits for a human to
  // press dispatch, which passes force=true through the chain.
  const proceed = verdict === "pursue" || (verdict === "watch" && force);
  finishRun(
    opp,
    run,
    verdict === "reject"
      ? "Rejected — not a fit"
      : verdict === "watch"
        ? proceed
          ? `Qualified on manual override · composite ${analysis.composite}`
          : `Held for review · composite ${analysis.composite}`
        : `Qualified · composite ${analysis.composite}`,
  );
  return proceed;
}

/* ------------------------------------------------------------------ planner */

async function plannerStage(opp: Opportunity) {
  const analysis = opp.analysis;
  if (!analysis) throw new Error("analyst has not run");
  const run = beginRun(opp, "planner");
  say(opp, run, `Budget from analyst: ${analysis.estHours}h, target $${analysis.estPayoutUsd}`);
  say(opp, run, "Breaking the deliverable into an ordered work breakdown…");

  let plan: Plan | null = null;
  if (run.engine === "model") {
    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `You are the planning agent. Turn this opportunity into a work breakdown that a chain of AI agents can execute, ending in something a human can send to the client unchanged.

${listingBrief(opp)}

ANALYST NOTES: ${analysis.rationale} (${analysis.estHours}h, $${analysis.estPayoutUsd}, skills: ${analysis.skills.join(", ") || "n/a"})

Return JSON: {"objective":"one sentence","steps":["5-8 ordered steps, each a concrete artefact or check"],"roster":[{"role":"producer|reviewer|closer|analyst","job":"one line"}],"acceptance":["4-6 testable checks"]}`,
      800,
    );
    if (res.ok) {
      const v = res.value;
      plan = {
        objective: typeof v.objective === "string" ? v.objective : "Deliver a review-ready package.",
        steps: Array.isArray(v.steps) ? v.steps.map(String).slice(0, 10) : [],
        roster: Array.isArray(v.roster)
          ? (v.roster as { role?: unknown; job?: unknown }[])
              .map((r) => ({ role: String(r.role ?? "producer"), job: String(r.job ?? "") }))
              .slice(0, 6)
          : [],
        acceptance: Array.isArray(v.acceptance) ? v.acceptance.map(String).slice(0, 8) : [],
      };
      say(opp, run, `Model produced ${plan.steps.length} steps and ${plan.acceptance.length} acceptance checks`);
    } else {
      say(opp, run, `Model unavailable (${res.error}) — using the standard breakdown`);
    }
  }

  if (!plan || !plan.steps.length) {
    plan = heuristicPlan(opp.title, analysis, analysis.skills);
    say(opp, run, `Standard breakdown generated: ${plan.steps.length} steps`);
  }

  mutate(() => {
    const live = findOpp(opp.id);
    if (!live) return;
    live.plan = plan!;
    live.status = "planned";
  });
  finishRun(opp, run, `Plan ready · ${plan.steps.length} steps`);
}

/* ----------------------------------------------------------------- producer */

async function producerStage(opp: Opportunity, feedback: string[] = []) {
  const analysis = opp.analysis;
  const plan = opp.plan;
  if (!analysis || !plan) throw new Error("analyst and planner must run first");
  const run = beginRun(opp, "producer");
  if (feedback.length) {
    say(opp, run, `Rework pass — rewriting against ${feedback.length} reviewer issue(s)`);
    feedback.forEach((f, i) => say(opp, run, `issue ${i + 1}: ${tidy(f, 160)}`));
  } else {
    say(opp, run, `Producing the deliverable for "${tidy(opp.title, 60)}"`);
    say(opp, run, "Drafting against the acceptance checklist, not generic filler…");
  }

  let deliverable: Deliverable | null = null;

  // GitHub work gets the repo-grounded route: read the real files, then write a
  // diff that is checked against the actual tree. Anything else uses the prose route.
  if (run.engine === "model" && opp.source === "github") {
    deliverable = await produceFromRepo({ opp, plan, feedback, report: (m) => say(opp, run, m) });
    // Belt and braces at the point of saving: a patch that touches no file, or has
    // no hunk, is not a deliverable. Drop it and let the prose route run instead.
    if (deliverable && !patchIsUsable(deliverable.patch)) {
      say(opp, run, "Repo route returned no usable diff — discarded rather than saved as a 0-file patch");
      deliverable = null;
    }
    if (deliverable?.patch) {
      const p = deliverable.patch;
      say(
        opp,
        run,
        `Patch ready · ${p.files.length} file(s), ${p.hunks} hunk(s) · ${
          p.problems.length ? `${p.problems.length} validation flag(s)` : "validated against HEAD"
        }`,
      );
    }
  }

  if (!deliverable && run.engine === "model") {
    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `You are the producer agent. Write the actual work product for this listing, as Markdown, so the operator can review it and send it. Be specific to this listing; no generic agency filler, no invented client facts, no placeholders.

${listingBrief(opp)}

PLAN:
${plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}
ACCEPTANCE:
${plan.acceptance.map((a) => `- ${a}`).join("\n")}

Return JSON: {"title":"short title","body":"complete markdown deliverable, 350-900 words, with a requirements section, the artefact itself, an acceptance checklist and a handover note"}`,
      2400,
    );
    if (res.ok) {
      const v = res.value;
      const body = typeof v.body === "string" ? v.body : "";
      if (body.length > 200) {
        deliverable = {
          title: typeof v.title === "string" ? v.title : `${opp.title} — delivery pack`,
          body,
          engine: "model",
        };
        say(opp, run, `Model draft complete · ${body.length} characters`);
      } else {
        say(opp, run, "Model returned a too-short draft — using the template scaffolder");
      }
    } else {
      say(opp, run, `Model unavailable (${res.error}) — wrote the structured scaffold instead`);
    }
  }

  if (!deliverable) {
    deliverable = templateDeliverable({
      title: opp.title,
      org: opp.org,
      source: opp.source,
      url: opp.url,
      excerpt: opp.excerpt,
      plan,
      analysis,
    });
    say(opp, run, "Structured scaffold written from the plan and listing text");
  }

  const stale = Boolean(opp.review || opp.invoice);
  mutate(() => {
    const live = findOpp(opp.id);
    if (!live) return;
    live.deliverable = deliverable!;
    // New work invalidates the old verdict: the previous review scored a different
    // draft, so it must not price this one, and its draft invoice goes with it.
    if (!["approved", "delivered", "paid"].includes(live.status)) {
      live.review = undefined;
      live.invoice = undefined;
      live.status = "produced";
    }
  });
  if (stale) say(opp, run, "Cleared the previous review and draft invoice — this draft has to earn its own verdict");
  finishRun(
    opp,
    run,
    deliverable.patch
      ? `${feedback.length ? "Reworked" : "Patch drafted"} · ${deliverable.patch.files.length} file(s), ${
          deliverable.patch.hunks
        } hunk(s) (${deliverable.engine})`
      : `Deliverable drafted (${deliverable.engine})`,
  );
}

/* ----------------------------------------------------------------- reviewer */

async function reviewerStage(opp: Opportunity): Promise<boolean> {
  const { deliverable, plan } = opp;
  if (!deliverable || !plan) throw new Error("producer has not run");
  const run = beginRun(opp, "reviewer");
  say(opp, run, "Checking the draft against the acceptance criteria…");

  let review: Review | null = null;
  // Only a model review that actually read this diff counts as a patch review;
  // a prose-only verdict must not be able to pass a patch.
  let patchReviewed = false;

  // Flags raised by the deterministic checks. Any one of them means the review
  // cannot pass, whatever the model returns — enforced in enforceGate below.
  const gateProblems: string[] = [];

  // A patch is only worth reviewing against the code it claims to change, so the
  // reviewer re-reads exactly those files and checks hunks, line numbers and behaviour.
  if (run.engine === "model" && deliverable.patch) {
    const patch = deliverable.patch;
    gateProblems.push(...patch.problems);
    if (!patchIsUsable(patch)) {
      gateProblems.push("the patch touches no file or holds no hunk — there is no change here to review");
      say(opp, run, "! the stored patch is empty — it cannot be scored as a change");
    }

    let source = "";
    const parsed = parseGithubListing(opp.url);
    // The files the diff edits come first, then anything else the producer read.
    const changed = patch.files.filter((f) => !f.created).map((f) => f.path);
    const targets = [...new Set([...changed, ...patch.read])].slice(0, 4);
    if (parsed && targets.length) {
      say(opp, run, `Re-reading ${targets.length} file(s) from ${parsed.full}@HEAD to audit the diff`);
      const files = await readFiles(parsed.full, targets, (m) => say(opp, run, m), 5000, 20_000);
      source = files
        .map((f) => {
          const lines = f.content.split("\n");
          return `=== FILE: ${f.path} (${lines.length} lines) ===\n${lines
            .map((l, i) => `${String(i + 1).padStart(4, " ")}| ${l}`)
            .join("\n")}`;
        })
        .join("\n\n");
      say(opp, run, `Loaded ${files.length} file(s) of real source for the review`);
      // A change in a file the reviewer could not read back is unverified, not verified.
      const unread = changed.filter((p) => !files.some((f) => f.path === p));
      if (unread.length) {
        gateProblems.push(`${unread.join(", ")} could not be re-read at HEAD — the change there is unverified`);
        say(opp, run, `! ${unread.length} changed file(s) could not be read back — the review cannot pass on them`);
      }
    } else if (changed.length) {
      gateProblems.push("the diff was not checked against real source at HEAD — every change in it is unverified");
    }

    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `You are the review agent. This is a unified diff against real source at HEAD. Judge it the way a maintainer reviewing a pull request would: does it apply, is anything invented, does it actually fix the issue, and would it pass CI?

ISSUE: ${opp.title}\n${tidy(opp.excerpt, 1500)}

ACCEPTANCE CHECKS:
${plan.acceptance.map((a) => `- ${a}`).join("\n")}

REAL SOURCE AT HEAD (numbered lines):
${source || "(source could not be re-read — judge only what the diff shows, and say so)"}

DIFF:
${tidy(patch.diff, 9000)}

AUTOMATED CHECKS ALREADY RUN: ${
        gateProblems.length ? gateProblems.join("; ") : "all paths exist at HEAD, line numbers in range, hunk context matches"
      }

Do not reward good prose, and do not inflate the score. Look for: hunk context that does not match the real lines, wrong line numbers, undefined identifiers or missing imports, behaviour that would not produce the issue's expected result, tests left unupdated, and anything asserted that the source does not support.

SCORING — apply literally:
- 95-100: applies, complete, and every identifier, prop, import and callee signature it uses is visible in the source above; no test or type update is missing.
- 70-94: applies and is plausible, but at least one assumption could not be verified from the source above.
- 40-69: applies but has a defect or gap a maintainer would bounce.
- 0-39: would not apply, invents APIs, or does not address the issue.
- If a call site gains or loses arguments, the callee's definition must be in the source above and its parameter list must match. If it is not there, that is an issue and the score cannot exceed 69.
- If AUTOMATED CHECKS lists any flag, the score cannot exceed 69.
- Score 90+ only when you can name the exact lines you verified.

Return JSON: {"pass":true|false,"score":0-100,"issues":["specific, actionable problems, max 6"],"checked":["files you verified against the source"]}`,
      900,
      120_000,
    );
    if (res.ok) {
      const v = res.value;
      review = {
        pass: Boolean(v.pass),
        score: clamp(round(Number(v.score) || 60)),
        issues: Array.isArray(v.issues) ? v.issues.map(String).slice(0, 8) : [],
        checked: Array.isArray(v.checked) ? v.checked.map(String).slice(0, 6) : undefined,
        engine: "model",
      };
      patchReviewed = true;
      say(opp, run, `Model review of the patch: ${review.pass ? "pass" : "changes requested"} · ${review.score}/100`);
    } else {
      say(opp, run, `Model unavailable (${res.error}) — running structural checks`);
    }
  }

  if (!review && run.engine === "model") {
    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `You are the review agent. Judge this draft as a demanding client would. Reject placeholders, unverifiable claims, scope gaps and work that could not be delivered by an AI agent.

ACCEPTANCE CHECKS:
${plan.acceptance.map((a) => `- ${a}`).join("\n")}

DRAFT:
${tidy(deliverable.body, 9000)}

Return JSON: {"pass":true|false,"score":0-100,"issues":["specific, actionable problems, max 6"]}`,
      700,
    );
    if (res.ok) {
      const v = res.value;
      review = {
        pass: Boolean(v.pass),
        score: clamp(round(Number(v.score) || 60)),
        issues: Array.isArray(v.issues) ? v.issues.map(String).slice(0, 8) : [],
        engine: "model",
      };
      say(opp, run, `Model review: ${review.pass ? "pass" : "changes requested"} · ${review.score}/100`);
    } else {
      say(opp, run, `Model unavailable (${res.error}) — running structural checks`);
    }
  }

  if (!review) {
    review = templateReview(deliverable, plan);
    say(opp, run, `Structural check: ${review.issues.length} issue(s), score ${review.score}`);
  }

  // The prompt asks the model to cap a flagged diff and to pass only what it
  // verified. This makes that true even when the model ignores it, and drops the
  // flags into the issues so a rework pass is told exactly what broke. A patch
  // present in the deliverable also means only a review of that diff can pass it.
  review = enforceGate(review, gateProblems, {
    log: (m) => say(opp, run, m),
    scope: { patch: Boolean(deliverable.patch), patchReviewed, templateDrafted: deliverable.engine === "template" },
  });

  mutate(() => {
    const live = findOpp(opp.id);
    if (!live) return;
    live.review = review!;
    // Never walk an approved/delivered/paid opportunity backwards just because the
    // reviewer was re-run; the verdict is still recorded either way.
    if (!["approved", "delivered", "paid"].includes(live.status)) live.status = "reviewed";
  });

  // A failed review must not leave a draft invoice standing: that draft is exactly
  // what the approve button would turn into a real invoice.
  if (!review.pass) voidDraftInvoice(opp.id);

  finishRun(opp, run, `Reviewed · ${review.score}/100${review.pass ? "" : " · issues noted"}`);
  return review.pass;
}

/* ------------------------------------------------------------------- closer */

async function closerStage(opp: Opportunity): Promise<boolean> {
  const { analysis, plan, deliverable, review } = opp;
  if (!analysis || !plan || !deliverable) throw new Error("earlier stages must run first");

  // Hard gate: the closer only prices work that a review has passed. A rejected
  // patch must never become an invoice.
  if (!review || !review.pass) {
    haltOnFailedReview(
      opp.id,
      false,
      review ? `review ${review.score}/100 did not pass` : "no review on record",
    );
    return false;
  }

  const run = beginRun(opp, "closer");
  say(opp, run, "Pricing the work and drafting the outreach message…");

  let proposal: Proposal | null = null;
  if (run.engine === "model") {
    const res = await callJson<Record<string, unknown>>(
      SYSTEM,
      `You are the closer agent. Write the message that accompanies this deliverable. It must be short, specific to the listing, free of hype and free of invented credentials. Do not claim the work has already been accepted or paid.

${listingBrief(opp)}

ANALYSIS: ${analysis.rationale}
PRICE TARGET: $${analysis.estPayoutUsd} for ~${analysis.estHours}h

Return JSON: {"subject":"email subject","body":"120-220 words, plain text, ends with a signature placeholder","priceUsd":number,"terms":["3-4 short payment terms"]}`,
      900,
    );
    if (res.ok) {
      const v = res.value;
      if (typeof v.body === "string" && v.body.length > 80) {
        proposal = {
          subject: typeof v.subject === "string" ? v.subject : `Re: ${opp.title}`,
          body: v.body,
          priceUsd: clamp(round(Number(v.priceUsd) || analysis.estPayoutUsd), 20, 100_000),
          terms: Array.isArray(v.terms) ? v.terms.map(String).slice(0, 5) : [],
        };
        say(opp, run, `Proposal drafted at $${proposal.priceUsd}`);
      }
    } else {
      say(opp, run, `Model unavailable (${res.error}) — using the proposal template`);
    }
  }

  if (!proposal) {
    proposal = templateProposal({
      title: opp.title,
      excerpt: opp.excerpt,
      org: opp.org,
      url: opp.url,
      analysis,
      plan,
    });
    say(opp, run, `Proposal drafted at $${proposal.priceUsd} from the standard template`);
  }

  const handle = getState().settings.paymentHandle.trim() || "{{payment handle — set in Settings}}";
  proposal.terms = proposal.terms.map((t) => t.replace("{{payment handle}}", handle));

  mutate((s) => {
    const live = findOpp(opp.id);
    if (!live) return;
    live.proposal = proposal!;
    live.invoice = {
      number: nextInvoiceNumber(),
      amountUsd: proposal!.priceUsd,
      status: "draft",
      issuedAt: undefined,
    };
    live.status = "ready";
    live.running = false;
    s.settings.modelStatus = modelStatus();
  });
  finishRun(opp, run, `Awaiting your approval · invoice ${opp.invoice?.number ?? ""}`);
  logActivity("human", `Approval needed: ${tidy(opp.title, 60)} — nothing has been sent`, opp.id);
  return true;
}

const STAGES = ["analyst", "planner", "producer", "reviewer", "closer"] as const;
type Stage = (typeof STAGES)[number];

/**
 * A draft invoice exists only so a human can approve it. When a review fails, the
 * draft is withdrawn — there is nothing to approve until the work passes.
 */
function voidDraftInvoice(id: string): string | undefined {
  const live = findOpp(id);
  const invoice = live?.invoice;
  if (!live || !invoice || invoice.status !== "draft") return undefined;
  mutate(() => {
    live.invoice = undefined;
  });
  logActivity("human", `Withdrawn draft ${invoice.number} — the review did not pass, so nothing is invoiced`, id);
  return invoice.number;
}

/** Stops the chain at the review gate and says why. Never drafts an invoice. */
function haltOnFailedReview(id: string, afterRework: boolean, reason: string) {
  const live = findOpp(id);
  if (!live) return;
  voidDraftInvoice(id);
  mutate(() => {
    live.running = false;
    if (!["approved", "delivered", "paid"].includes(live.status)) live.status = "reviewed";
  });
  logActivity(
    "agent",
    `Chain stopped at review · ${live.review?.score ?? 0}/100 · ${reason}${
      afterRework ? " after one rework pass" : ""
    } — no invoice drafted`,
    id,
  );
}

/** Feeds the reviewer's issues back to the producer, then reviews the new draft. */
async function reworkPass(opp: Opportunity, feedback: string[]): Promise<boolean> {
  logActivity(
    "agent",
    `Rework pass · ${feedback.length} reviewer issue(s) sent back to the producer on ${tidy(opp.title, 50)}`,
    opp.id,
  );
  await producerStage(opp, feedback);
  const fresh = findOpp(opp.id);
  if (!fresh) return false;
  return reviewerStage(fresh);
}

async function runStageInner(opp: Opportunity, stage: Stage, force: boolean): Promise<boolean> {
  switch (stage) {
    case "analyst":
      return analystStage(opp, force);
    case "planner":
      await plannerStage(opp);
      return true;
    case "producer":
      await producerStage(opp);
      return true;
    case "reviewer":
      return reviewerStage(opp);
    case "closer":
      return closerStage(opp);
  }
}

export async function runStage(id: string, stage: Stage): Promise<void> {
  if (running.has(id)) return;
  const opp = findOpp(id);
  if (!opp) return;
  running.add(id);
  try {
    const verdictOk = await runStageInner(opp, stage, true);
    if (stage === "analyst" && !verdictOk) {
      logActivity("agent", `Chain stopped at analyst for ${tidy(opp.title, 50)}`, opp.id);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const live = findOpp(id);
    if (live) {
      const last = live.runs[live.runs.length - 1];
      if (last && last.status === "running") {
        last.status = "failed";
        last.finishedAt = nowIso();
        last.summary = msg;
        last.logs.push({ t: nowIso(), msg: `failed: ${msg}` });
      }
      live.running = false;
    }
    logActivity("error", `Agent error on ${tidy(opp.title, 50)}: ${msg}`, id);
    broadcast();
  } finally {
    running.delete(id);
  }
}

export async function runChain(id: string, from: Stage = "analyst", force = false): Promise<void> {
  if (running.has(id)) return;
  const opp = findOpp(id);
  if (!opp) return;
  running.add(id);
  try {
    const startAt = STAGES.indexOf(from);
    let reworked = false;
    for (let i = Math.max(0, startAt); i < STAGES.length; i++) {
      const stage = STAGES[i];
      const live = findOpp(id);
      if (!live) break;
      let ok = await runStageInner(live, stage, force);

      // The review gate: a failed review gets exactly one rework pass, then the
      // chain stops. The closer never runs on work that has not passed.
      if (stage === "reviewer" && !ok) {
        const reviewed = findOpp(id);
        const issues = reviewed?.review?.issues ?? [];
        if (reworked || !issues.length) {
          haltOnFailedReview(
            id,
            reworked,
            reworked ? "still rejected" : "rejected, with no actionable issues to rework",
          );
        } else {
          reworked = true;
          ok = reviewed ? await reworkPass(reviewed, issues) : false;
          if (ok) {
            logActivity("agent", `Rework passed review on ${tidy(live.title, 50)} · continuing the chain`, id);
          } else {
            haltOnFailedReview(id, true, "still rejected");
          }
        }
      }

      if (!ok) break;
      await sleep(60);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const live = findOpp(id);
    if (live) {
      live.running = false;
      const last = live.runs[live.runs.length - 1];
      if (last && last.status === "running") {
        last.status = "failed";
        last.finishedAt = nowIso();
        last.summary = msg;
        last.logs.push({ t: nowIso(), msg: `failed: ${msg}` });
      }
    }
    logActivity("error", `Chain error: ${msg}`, id);
  } finally {
    running.delete(id);
    const live = findOpp(id);
    if (live) mutate(() => { live.running = false; });
  }
}

/* ---------------------------------------------------------------- rework */

/**
 * Human-triggered rework: take the reviewer's outstanding issues, have the
 * producer rewrite the draft against them, re-review, and only then let the
 * closer price it. One pass — a second failure stops here.
 */
export async function runRework(id: string): Promise<void> {
  if (running.has(id)) return;
  const opp = findOpp(id);
  if (!opp) return;
  const issues = opp.review && !opp.review.pass ? opp.review.issues : [];
  if (!issues.length) return;
  running.add(id);
  mutate(() => {
    opp.running = true;
  });
  try {
    const passed = await reworkPass(opp, issues);
    if (!passed) {
      haltOnFailedReview(id, true, "still rejected");
      return;
    }
    logActivity("agent", `Rework passed review on ${tidy(opp.title, 50)} · ${opp.review?.score ?? 0}/100`, id);
    const fresh = findOpp(id);
    if (fresh) await closerStage(fresh);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const live = findOpp(id);
    if (live) {
      const last = live.runs[live.runs.length - 1];
      if (last && last.status === "running") {
        last.status = "failed";
        last.finishedAt = nowIso();
        last.summary = msg;
        last.logs.push({ t: nowIso(), msg: `failed: ${msg}` });
      }
      live.running = false;
    }
    logActivity("error", `Rework error on ${tidy(opp.title, 50)}: ${msg}`, id);
    broadcast();
  } finally {
    running.delete(id);
  }
}

/* -------------------------------------------------------------------- scout */

function normalizeUrl(url: string): string {
  return url.replace(/[#?].*$/, "").replace(/\/$/, "").toLowerCase();
}

export async function runScout(): Promise<void> {
  if (scoutRunning) return;
  scoutRunning = true;
  const enabled = (Object.entries(getState().settings.sources) as [SourceId, boolean][])
    .filter(([, on]) => on)
    .map(([id]) => id);

  mutate((s) => {
    s.scout.running = true;
    s.scout.logs = [];
  });

  const log = (msg: string) => {
    mutate((s) => {
      s.scout.logs.push({ t: nowIso(), msg });
      if (s.scout.logs.length > 120) s.scout.logs.splice(0, s.scout.logs.length - 120);
    });
  };

  try {
    if (!enabled.length) {
      log("No sources enabled — turn one on in Settings.");
      return;
    }
    log(`Scanning ${enabled.length} public source${enabled.length > 1 ? "s" : ""} for paid work…`);
    const { items, reports } = await scoutAll(enabled, log);

    const existingUrls = new Set(getState().opportunities.map((o) => normalizeUrl(o.url)));
    const existingTitles = new Set(getState().opportunities.map((o) => o.title.toLowerCase().slice(0, 60)));
    const added: Opportunity[] = [];

    for (const item of items) {
      const urlKey = normalizeUrl(item.url);
      const titleKey = item.title.toLowerCase().slice(0, 60);
      if (existingUrls.has(urlKey) || existingTitles.has(titleKey)) continue;
      existingUrls.add(urlKey);
      existingTitles.add(titleKey);

      const opp: Opportunity = {
        id: uid("opp"),
        source: item.source,
        url: item.url,
        title: item.title,
        org: item.org,
        excerpt: item.excerpt,
        postedAt: item.postedAt,
        payoutHintUsd: item.payoutHintUsd,
        tags: item.tags,
        discoveredAt: nowIso(),
        status: "discovered",
        running: false,
        runs: [],
        repo: item.repo,
        trust: trustFromRepo(item.repo, `${item.title} ${item.excerpt}`),
      };
      added.push(opp);
      addOpportunity(opp);
    }

    const errs = reports.filter((r) => r.error);
    const summary = `${added.length} new opportunit${added.length === 1 ? "y" : "ies"} from ${enabled.length} source${enabled.length > 1 ? "s" : ""} (${items.length} listings seen)`;
    log(`✓ ${summary}`);
    for (const r of errs) log(`! ${SOURCE_META[r.source]?.label ?? r.source}: ${r.error}`);

    mutate((s) => {
      s.scout.lastRunAt = nowIso();
      s.scout.summary = summary;
      s.scout.running = false;
    });
    logActivity(errs.length && !added.length ? "error" : "scout", `Scout: ${summary}`);

    if (getState().settings.autopilot && added.length) {
      const floor = getState().settings.minPayoutUsd;
      const ranked = added
        .map((opp) => ({
          opp,
          pre: heuristicAnalysis({
            title: opp.title,
            excerpt: opp.excerpt,
            tags: opp.tags,
            payoutHintUsd: opp.payoutHintUsd,
            source: opp.source,
          }).composite,
        }))
        .filter((c) => c.pre >= 45 && (c.opp.payoutHintUsd ?? floor) >= floor)
        .sort((a, b) => b.pre - a.pre)
        .slice(0, 5);

      if (!ranked.length) {
        log("Autopilot: nothing cleared the pre-screen (machine-fit / payout floor).");
      } else {
        log(`Autopilot: dispatching ${ranked.length} listing(s) with the best machine-fit…`);
        ranked.forEach((c, i) => {
          setTimeout(() => void runChain(c.opp.id), 350 * i);
        });
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`✕ scout failed: ${msg}`);
    logActivity("error", `Scout failed: ${msg}`);
    mutate((s) => {
      s.scout.running = false;
    });
  } finally {
    scoutRunning = false;
  }
}

/* --------------------------------------------------------------- human gates */

export function approveOpp(id: string): boolean {
  const opp = findOpp(id);
  if (!opp || opp.status !== "ready") return false;
  // Nothing reaches an invoice without a review that passed and a draft to approve.
  if (!opp.review || !opp.review.pass || !opp.invoice) {
    logActivity("human", `Blocked approval of ${tidy(opp.title, 50)} — no passing review on record`, id);
    return false;
  }
  const handle = getState().settings.paymentHandle.trim();
  mutate(() => {
    opp.status = "approved";
    if (opp.invoice) {
      opp.invoice.status = "sent";
      opp.invoice.issuedAt = nowIso();
    }
    if (handle && opp.proposal) {
      opp.proposal.terms = opp.proposal.terms.map((t) => t.replace(/\{\{.*?\}\}/g, handle));
    }
  });
  logActivity("human", `Approved ${opp.invoice?.number ?? ""} · ${tidy(opp.title, 50)} — send the proposal yourself; no message is sent automatically`, id);
  return true;
}

export function markDelivered(id: string): boolean {
  const opp = findOpp(id);
  if (!opp || opp.status !== "approved") return false;
  mutate(() => {
    opp.status = "delivered";
  });
  logActivity("human", `Marked delivered: ${tidy(opp.title, 50)}`, id);
  return true;
}

export function markPaid(id: string, method?: string): boolean {
  const opp = findOpp(id);
  if (!opp || !opp.invoice || opp.invoice.status === "paid") return false;
  if (opp.status !== "approved" && opp.status !== "delivered") return false;
  mutate(() => {
    opp.invoice!.status = "paid";
    opp.invoice!.paidAt = nowIso();
    opp.invoice!.method = method?.trim() || getState().settings.paymentHandle.trim() || "manual";
    opp.status = "paid";
  });
  logActivity(
    "money",
    `Collected ${opp.invoice.number} · $${opp.invoice.amountUsd} from ${opp.org}`,
    id,
  );
  return true;
}

export function rejectOpp(id: string, reason: string): boolean {
  const opp = findOpp(id);
  if (!opp) return false;
  mutate(() => {
    opp.status = "rejected";
    opp.rejectReason = reason || "Rejected by operator";
    opp.running = false;
  });
  logActivity("human", `Dismissed: ${tidy(opp.title, 50)}`, id);
  return true;
}

