import { useEffect, useState } from "react";
import { Autocomplete } from "@hyperwrite/autocomplete/react";
import type { AgentRole, Opportunity } from "../shared/types";
import { money, timeAgo, clock, duration, tone, SOURCE_LABEL } from "./format";
import { Markdown, ScoreBar, Section, StatusChip, type Act } from "./ui";
import { getAutocompleteClient } from "./autocomplete";

const ROLE_LABEL: Record<AgentRole, string> = {
  analyst: "Analyst",
  planner: "Planner",
  producer: "Producer",
  reviewer: "Reviewer",
  closer: "Closer",
};

const ROLE_BLURB: Record<AgentRole, string> = {
  analyst: "scores machine-fit, payout and payment risk",
  planner: "builds the work breakdown",
  producer: "writes the actual deliverable",
  reviewer: "audits the draft before it ships",
  closer: "prices the work, drafts outreach + invoice",
};

export function Detail({
  opp,
  act,
  pending,
}: {
  opp: Opportunity;
  act: Act;
  pending: string | null;
}) {
  const [proposalDraft, setProposalDraft] = useState(opp.proposal?.body ?? "");
  const [copied, setCopied] = useState<string | null>(null);

  // Fetches browser tokens from our own session route and renews them itself.
  // Sign-out resets it; see src/autocomplete.ts for why it is not disposed here.
  const autocomplete = getAutocompleteClient();

  useEffect(() => {
    setProposalDraft(opp.proposal?.body ?? "");
  }, [opp.id, opp.proposal?.body]);

  const a = opp.analysis;
  const busy = (key: string) => pending === key;
  const closed = ["approved", "delivered", "paid"].includes(opp.status);

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      setCopied(null);
    }
  }

  function saveFile(text: string, name: string, type: string) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    URL.revokeObjectURL(url);
  }

  function download() {
    if (!opp.deliverable) return;
    saveFile(
      opp.deliverable.body,
      `${opp.deliverable.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 70)}.md`,
      "text/markdown;charset=utf-8",
    );
  }

  function downloadDiff() {
    const patch = opp.deliverable?.patch;
    if (!patch) return;
    const slug = patch.files[0]?.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "change";
    saveFile(patch.diff, `${slug}.patch`, "text/x-diff;charset=utf-8");
  }

  const stageFor = (role: AgentRole) => opp.runs.filter((r) => r.role === role).slice(-1)[0];

  return (
    <div className="detail">
      <header className="detail-head">
        <div className="kicker">
          <span className={`src src-${opp.source}`}>{SOURCE_LABEL[opp.source] ?? opp.source}</span>
          <span className="sep">/</span>
          <span>{opp.org}</span>
          <span className="sep">/</span>
          <span title={opp.postedAt ? new Date(opp.postedAt).toUTCString() : undefined}>
            posted {timeAgo(opp.postedAt)}
          </span>
          <span className="sep">/</span>
          <span>found {timeAgo(opp.discoveredAt)}</span>
        </div>
        <div className="title-row">
          <h1>{opp.title}</h1>
          <StatusChip status={opp.status} />
          {opp.running ? <span className="pulse" aria-label="chain running" /> : null}
        </div>
        <div className="head-facts">
          <span>
            <b>{money(opp.proposal?.priceUsd ?? opp.analysis?.estPayoutUsd ?? opp.payoutHintUsd)}</b>{" "}
            {opp.proposal ? "priced" : opp.payoutHintUsd ? "listed payout" : "estimated"}
          </span>
          {a ? (
            <>
              <span>
                <b>{a.estHours}h</b> effort
              </span>
              <span>
                composite <b>{a.composite}</b>
              </span>
            </>
          ) : null}
          <a href={opp.url} target="_blank" rel="noreferrer noopener" className="link">
            open listing ↗
          </a>
        </div>

        <div className="actions">
          {!closed && (
            <button
              className="btn primary"
              disabled={opp.running || busy("chain")}
              onClick={() => void act("POST", `/api/opportunities/${opp.id}/run`, {}, "chain")}
            >
              {opp.running ? "chain running…" : opp.status === "discovered" ? "dispatch agents" : "re-run full chain"}
            </button>
          )}
          {opp.review && !opp.review.pass && !closed && opp.review.issues.length > 0 && (
            <button
              className="btn"
              disabled={opp.running || busy("rework")}
              title="send the reviewer's issues back to the producer, then re-review"
              onClick={() => void act("POST", `/api/opportunities/${opp.id}/run`, { stage: "rework" }, "rework")}
            >
              {busy("rework") ? "reworking…" : "rework once"}
            </button>
          )}
          {opp.status === "ready" && opp.review?.pass && (
            <button
              className="btn mint"
              disabled={busy("approve")}
              onClick={() => void act("POST", `/api/opportunities/${opp.id}/approve`, {}, "approve")}
            >
              {busy("approve") ? "invoicing…" : "approve & invoice"}
            </button>
          )}
          {opp.status === "approved" && (
            <button
              className="btn"
              disabled={busy("deliver")}
              onClick={() => void act("POST", `/api/opportunities/${opp.id}/deliver`, {}, "deliver")}
            >
              mark delivered
            </button>
          )}
          {(opp.status === "approved" || opp.status === "delivered") && (
            <button
              className="btn mint"
              disabled={busy("paid")}
              onClick={() => void act("POST", `/api/opportunities/${opp.id}/paid`, {}, "paid")}
            >
              {busy("paid") ? "recording…" : "mark paid"}
            </button>
          )}
          {!["paid", "rejected"].includes(opp.status) && (
            <button
              className="btn ghost"
              disabled={busy("reject")}
              onClick={() =>
                void act("POST", `/api/opportunities/${opp.id}/reject`, { reason: "dismissed in console" }, "reject")
              }
            >
              dismiss
            </button>
          )}
        </div>
      </header>

      <div className="detail-body">
        {opp.status === "rejected" && opp.rejectReason ? (
          <div className="banner warn">
            <strong>Rejected</strong>
            <span>{opp.rejectReason}</span>
          </div>
        ) : null}

        {opp.review && !opp.review.pass && !closed ? (
          <div className="banner warn">
            <strong>Chain halted at review</strong>
            <span>
              {opp.review.score}/100 — the closer did not run, so there is no invoice to approve. Use “rework once” to send
              these issues back to the producer for a single revision and re-review.
            </span>
          </div>
        ) : null}

        {a ? (
          <Section
            label="Analyst score"
            meta={<span className={`engine engine-${a.engine}`}>{a.engine}</span>}
          >
            <div className="score-grid">
              <div className={`composite ${tone(a.composite)}`}>
                <b>{a.composite}</b>
                <span>/100</span>
                <em>{a.verdict}</em>
              </div>
              <div className="bars">
                <ScoreBar label="machine-fit" value={a.automatable} hint="How much of the deliverable an agent can actually produce" />
                <ScoreBar label="payout value" value={a.value} />
                <ScoreBar label="effort" value={a.effort} invert hint="Lower is better" />
                <ScoreBar label="payment risk" value={a.risk} invert hint="Lower is better" />
              </div>
            </div>
            <p className="rationale">{a.rationale}</p>
            <div className="tagrow">
              {a.skills.map((s) => (
                <span className="tag" key={s}>
                  {s}
                </span>
              ))}
              {a.redFlags.map((s) => (
                <span className="tag danger" key={s}>
                  ⚠ {s}
                </span>
              ))}
            </div>
            <div className="mini-facts">
              <span>
                est. payout <b>{money(a.estPayoutUsd)}</b>
              </span>
              <span>
                est. effort <b>{a.estHours}h</b>
              </span>
              {opp.payoutHintUsd ? (
                <span>
                  advertised <b>{money(opp.payoutHintUsd)}</b>
                </span>
              ) : (
                <span>
                  advertised <b>n/a</b>
                </span>
              )}
              {opp.trust ? (
                <span title={opp.trust.notes.join("; ")}>
                  repo trust <b>{opp.trust.score}/100</b>
                </span>
              ) : null}
            </div>
          </Section>
        ) : null}

        <Section
          label="Agent chain"
          meta={
            opp.runs.length ? (
              <span>
                {opp.runs.filter((r) => r.status === "done").length}/{opp.runs.length} runs complete
              </span>
            ) : (
              <span>idle</span>
            )
          }
        >
          <div className="chain">
            {(Object.keys(ROLE_LABEL) as AgentRole[]).map((role, index) => {
              const run = stageFor(role);
              const status = run?.status ?? "queued";
              return (
                <div className={`run run-${status}`} key={role}>
                  <div className="run-rail">
                    <span className={`dot ${status}`} />
                    {index < 4 ? <span className="rail-line" /> : null}
                  </div>
                  <div className="run-main">
                    <div className="run-head">
                      <span className="run-role">{ROLE_LABEL[role]}</span>
                      {run ? <span className={`engine engine-${run.engine ?? "heuristic"}`}>{run.engine}</span> : null}
                      <span className="run-status">{status === "queued" ? ROLE_BLURB[role] : status}</span>
                      {run ? <span className="run-time">{duration(run.startedAt, run.finishedAt)}</span> : null}
                      <button
                        className="mini"
                        title={`re-run ${ROLE_LABEL[role].toLowerCase()}`}
                        disabled={opp.running || closed}
                        onClick={() =>
                          void act("POST", `/api/opportunities/${opp.id}/run`, { stage: role }, `stage-${role}`)
                        }
                      >
                        ↻
                      </button>
                    </div>
                    {run?.summary ? <div className="run-summary">{run.summary}</div> : null}
                    {run && run.logs.length ? (
                      <details open={run.status === "running" ? true : undefined}>
                        <summary>
                          log · {run.logs.length} line{run.logs.length === 1 ? "" : "s"}
                        </summary>
                        <pre className="log">
                          {run.logs.map((line, i) => (
                            <div key={i}>
                              <span className="log-t">{clock(line.t)}</span> {line.msg}
                            </div>
                          ))}
                        </pre>
                      </details>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>

        {opp.plan ? (
          <Section label="Work breakdown" meta={<span>{opp.plan.steps.length} steps</span>}>
            <p className="objective">{opp.plan.objective}</p>
            <ol className="steps">
              {opp.plan.steps.map((step, i) => (
                <li key={i}>
                  <span className="step-n">{String(i + 1).padStart(2, "0")}</span>
                  {step}
                </li>
              ))}
            </ol>
            <div className="roster">
              {opp.plan.roster.map((r) => (
                <div className="roster-row" key={`${r.role}-${r.job}`}>
                  <span className="roster-role">{r.role}</span>
                  <span>{r.job}</span>
                </div>
              ))}
            </div>
            <div className="checks">
              <div className="checks-head">acceptance checks</div>
              {opp.plan.acceptance.map((c, i) => (
                <div className="check" key={i}>
                  <span>◻</span> {c}
                </div>
              ))}
            </div>
          </Section>
        ) : null}

        {opp.deliverable ? (
          <Section
            label="Deliverable"
            meta={
              <div className="card-tools">
                <span className={`engine engine-${opp.deliverable.engine}`}>{opp.deliverable.engine}</span>
                <button className="mini" onClick={() => download()}>
                  download .md
                </button>
                <button className="mini" onClick={() => void copy(opp.deliverable!.body, "deliv")}>
                  {copied === "deliv" ? "copied" : "copy"}
                </button>
              </div>
            }
          >
            {opp.deliverable.patch ? (
              <div className="patch">
                <div className="patch-head">
                  <div className="patch-meta">
                    <b>{opp.deliverable.patch.repo}</b> @ {opp.deliverable.patch.ref}
                    <span className="muted">
                      {" "}
                      · {opp.deliverable.patch.files.length} file(s) · {opp.deliverable.patch.hunks} hunk(s) · read{" "}
                      {opp.deliverable.patch.read.length}
                    </span>
                  </div>
                  <div className="card-tools">
                    <button
                      className="mini"
                      onClick={() => void copy(opp.deliverable!.patch!.diff, "patch")}
                    >
                      {copied === "patch" ? "copied" : "copy diff"}
                    </button>
                    <button className="mini" onClick={() => downloadDiff()}>
                      download .patch
                    </button>
                  </div>
                </div>
                {opp.deliverable.patch.problems.length ? (
                  <div className="patch-note warn">
                    <b>validation flags</b>
                    <ul>
                      {opp.deliverable.patch.problems.map((p, i) => (
                        <li key={i}>{p}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="patch-note good">
                    checked against HEAD: every path exists, hunk line numbers are in range, hunk context matches the real source
                  </div>
                )}
                <div className="patch-files">
                  {opp.deliverable.patch.files.map((f) => (
                    <span className="patch-file" key={f.path}>
                      <span className="patch-path">{f.path}</span>
                      <span className="patch-count">
                        <i className="add">+{f.added}</i> <i className="del">−{f.removed}</i> {f.created ? "new" : ""}
                      </span>
                      <em>{f.change}</em>
                    </span>
                  ))}
                </div>
                <pre className="patch-body">{opp.deliverable.patch.diff}</pre>
                {opp.deliverable.patch.read.length ? (
                  <p className="hint">read before writing: {opp.deliverable.patch.read.join(", ")}</p>
                ) : null}
              </div>
            ) : null}
            <Markdown text={opp.deliverable.body} />
          </Section>
        ) : null}

        {opp.review ? (
          <Section
            label="Reviewer verdict"
            tone={opp.review.pass ? "good" : "warn"}
            meta={
              <span>
                {opp.review.pass ? "pass" : "changes requested"} · {opp.review.score}/100 · {opp.review.engine}
              </span>
            }
          >
            {opp.review.checked?.length ? (
              <p className="hint">diff checked against real source: {opp.review.checked.join(", ")}</p>
            ) : null}
            {opp.review.issues.length ? (
              <ul className="issues">
                {opp.review.issues.map((issue, i) => (
                  <li key={i}>{issue}</li>
                ))}
              </ul>
            ) : (
              <p className="muted">No structural issues found.</p>
            )}
          </Section>
        ) : null}

        {opp.proposal ? (
          <Section
            label="Outreach draft"
            meta={
              <div className="card-tools">
                <button className="mini" onClick={() => void copy(opp.proposal!.body, "prop")}>
                  {copied === "prop" ? "copied" : "copy"}
                </button>
                <button
                  className="mini"
                  disabled={busy("save-prop") || proposalDraft === opp.proposal.body}
                  onClick={() =>
                    void act(
                      "PATCH",
                      `/api/opportunities/${opp.id}`,
                      { proposalBody: proposalDraft },
                      "save-prop",
                    )
                  }
                >
                  {busy("save-prop") ? "saving…" : "save edit"}
                </button>
              </div>
            }
          >
            <div className="subject">
              <span>subject</span> {opp.proposal.subject}
            </div>
            <Autocomplete
              value={proposalDraft}
              onValueChange={setProposalDraft}
              messages={[]}
              contextKey={`draft:${opp.id}`}
              systemPrompt="Finish the operator's cold outreach email. Continue the current sentence in the same voice; never add a sign-off the draft does not already have."
              getSuggestions={autocomplete.getSuggestions}
              getAvailability={autocomplete.getAvailability}
              ghostColor="#5f6a7b"
            >
              <textarea
                className="proposal-edit"
                value={proposalDraft}
                spellCheck
                onChange={(e) => setProposalDraft(e.target.value)}
              />
            </Autocomplete>
            <div className="terms">
              {opp.proposal.terms.map((t, i) => (
                <span className="term" key={i}>
                  {t}
                </span>
              ))}
            </div>
            <p className="hint">
              Nothing is sent from here. Copy it, review it, send it from your own inbox.
            </p>
          </Section>
        ) : null}

        {opp.invoice ? (
          <Section label="Invoice" meta={<StatusChip status={opp.invoice.status} />}>
            <div className="invoice">
              <div>
                <span className="inv-label">number</span>
                <b>{opp.invoice.number}</b>
              </div>
              <div>
                <span className="inv-label">amount</span>
                <b className="big">{money(opp.invoice.amountUsd)}</b>
              </div>
              <div>
                <span className="inv-label">issued</span>
                <b>{opp.invoice.issuedAt ? timeAgo(opp.invoice.issuedAt) : "not issued"}</b>
              </div>
              <div>
                <span className="inv-label">paid</span>
                <b>{opp.invoice.paidAt ? timeAgo(opp.invoice.paidAt) : "—"}</b>
              </div>
            </div>
            <p className="hint">
              Settlement goes to your own account ({opp.invoice.method ?? "configure it in Settings"}). The console
              records the payment; it never moves money.
            </p>
          </Section>
        ) : null}

        <Section label="Listing source">
          <p className="excerpt">“{opp.excerpt}”</p>
          <div className="tagrow">
            {opp.tags.map((t) => (
              <span className="tag" key={t}>
                {t}
              </span>
            ))}
          </div>
          <a className="link" href={opp.url} target="_blank" rel="noreferrer noopener">
            {opp.url}
          </a>
        </Section>
      </div>
    </div>
  );
}
