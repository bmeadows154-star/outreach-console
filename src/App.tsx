import { useEffect, useMemo, useState } from "react";
import type { AppState, Opportunity, Settings } from "../shared/types";
import { metricsOf } from "../shared/metrics";
import { Detail } from "./Detail";
import { StatusChip, type Act } from "./ui";
import { clock, money, timeAgo, tone, SOURCE_LABEL } from "./format";
import { Login } from "./Login";
import { csrf, loadSession, signOut, type SessionInfo } from "./auth";
import { resetAutocompleteClient } from "./autocomplete";

type Filter = "all" | "live" | "awaiting" | "won" | "rejected";
type Tab = "opps" | "activity";

const SOURCES: { key: keyof Settings["sources"]; label: string; note: string }[] = [
  { key: "github", label: "GitHub bounties", note: "issues labelled bounty / help-wanted — public payout history" },
  { key: "hn", label: "Hacker News", note: "fresh freelance requests in comments — no escrow" },
];

function matchesFilter(opp: Opportunity, filter: Filter) {
  switch (filter) {
    case "live":
      return !["rejected", "paid"].includes(opp.status);
    case "awaiting":
      return opp.status === "ready" || opp.status === "approved" || opp.status === "delivered";
    case "won":
      return opp.status === "paid";
    case "rejected":
      return opp.status === "rejected";
    default:
      return true;
  }
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [explicitId, setExplicitId] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [tab, setTab] = useState<Tab>("opps");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<"new" | "score">("new");
  const [query, setQuery] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [modelTest, setModelTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [github, setGithub] = useState<{ authenticated: boolean; tokenUrl: string } | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sessionError, setSessionError] = useState(false);
  const signedIn = session?.authenticated === true;

  useEffect(() => {
    loadSession()
      .then(setSession)
      .catch(() => setSessionError(true));
  }, []);

  // Drafts need the operator session, so state and the event stream only load
  // once sign-in succeeds. Signing out tears both down and drops what the browser
  // was holding, so a signed-out tab does not keep showing the pipeline.
  useEffect(() => {
    if (!signedIn) {
      setState(null);
      return;
    }

    let alive = true;
    fetch("/api/state", { cache: "no-store", credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: { state: AppState }) => {
        if (alive) setState(data.state);
      })
      .catch(() => {
        if (alive) setNotice({ kind: "err", text: "could not load console state" });
      });

    const es = new EventSource("/api/events");
    let errors = 0;
    const onState = (event: MessageEvent) => {
      errors = 0;
      try {
        setState(JSON.parse(event.data) as AppState);
      } catch {
        /* ignore malformed frame */
      }
    };
    // A restart drops every session, so the stream starts answering 401. Ask the
    // server who we still are and fall back to the sign-in screen rather than
    // reconnecting forever. EventSource retries on its own; check once per outage.
    es.onerror = () => {
      errors += 1;
      if (errors > 1) return;
      loadSession()
        .then((next) => {
          if (alive && !next.authenticated) setSession(next);
        })
        .catch(() => {
          /* keep retrying — the network itself may be down */
        });
    };
    es.addEventListener("state", onState as EventListener);
    return () => {
      alive = false;
      es.close();
    };
  }, [signedIn]);

  useEffect(() => {
    let alive = true;
    fetch("/api/health")
      .then((r) => r.json())
      .then((data: { github?: { authenticated: boolean; tokenUrl: string } }) => {
        if (alive) setGithub(data.github ?? null);
      })
      .catch(() => {
        /* the settings sheet simply keeps its generic note */
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (showSettings && state) setDraft(state.settings);
  }, [showSettings, state]);

  const act: Act = async (method, path, body, label) => {
    setPending(label ?? path);
    try {
      const token = csrf();
      const res = await fetch(path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { "x-csrf-token": token } : {}),
        },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as { error?: string };
        setNotice({ kind: "err", text: data.error ?? `request failed (${res.status})` });
        return false;
      }
      return true;
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "network error" });
      return false;
    } finally {
      setPending(null);
    }
  };

  async function testModel() {
    setPending("model-test");
    setModelTest(null);
    try {
      const token = csrf();
      const res = await fetch("/api/model/test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { "x-csrf-token": token } : {}),
        },
        body: "{}",
      });
      const data = (await res.json()) as { ok?: boolean; sample?: string; error?: string };
      setModelTest(
        data.ok
          ? { ok: true, text: `model replied: “${data.sample ?? ""}”` }
          : { ok: false, text: data.error ?? "test failed" },
      );
    } catch (err) {
      setModelTest({ ok: false, text: err instanceof Error ? err.message : "network error" });
    } finally {
      setPending(null);
    }
  }

  const metrics = useMemo(() => (state ? metricsOf(state) : null), [state]);

  const visible = useMemo(() => {
    if (!state) return [];
    const q = query.trim().toLowerCase();
    const list = state.opportunities.filter(
      (o) =>
        matchesFilter(o, filter) &&
        (!q ||
          `${o.title} ${o.org} ${o.tags.join(" ")} ${o.excerpt}`.toLowerCase().includes(q)),
    );
    return [...list].sort((a, b) => {
      if (sort === "score") return (b.analysis?.composite ?? -1) - (a.analysis?.composite ?? -1);
      return Date.parse(b.discoveredAt) - Date.parse(a.discoveredAt);
    });
  }, [state, filter, query, sort]);

  const selected = useMemo(() => {
    if (!state) return null;
    const byId = explicitId ? state.opportunities.find((o) => o.id === explicitId) : undefined;
    return byId ?? visible[0] ?? state.opportunities[0] ?? null;
  }, [state, explicitId, visible]);

  if (!session) {
    return (
      <div className="boot">
        <span className="pulse" />
        {sessionError ? " could not reach the console server — reload the page" : " connecting to the console…"}
      </div>
    );
  }

  if (!session.authenticated) {
    return <Login initialized={session.initialized} onSignedIn={setSession} />;
  }

  if (!state || !metrics) {
    return (
      <div className="boot">
        <span className="pulse" /> connecting to the console…
      </div>
    );
  }

  const activeSources = SOURCES.filter((s) => state.settings.sources[s.key]).length;
  const model = state.settings.modelStatus;
  const filterCounts: Record<Filter, number> = {
    all: state.opportunities.length,
    live: state.opportunities.filter((o) => matchesFilter(o, "live")).length,
    awaiting: state.opportunities.filter((o) => matchesFilter(o, "awaiting")).length,
    won: state.opportunities.filter((o) => matchesFilter(o, "won")).length,
    rejected: state.opportunities.filter((o) => matchesFilter(o, "rejected")).length,
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden />
          <div>
            <b>AUTONOME</b>
            <em>agentic revenue ops</em>
          </div>
        </div>

        <div className="topbar-right">
          <span className={`engine-badge engine-${model === "ok" ? "model" : "template"}`}>
            {model === "ok"
              ? `model · ${state.settings.modelName}`
              : model === "unavailable"
                ? "model unreachable · heuristic"
                : "heuristic + template"}
          </span>
          <span className="topbar-stat">
            {activeSources} source{activeSources === 1 ? "" : "s"}
            {metrics.running ? ` · ${metrics.running} agent${metrics.running === 1 ? "" : "s"} live` : ""}
          </span>
          <button
            className="btn primary"
            disabled={state.scout.running}
            onClick={() => {
              void act("POST", "/api/scout", {}, "scout").then((ok) => {
                if (ok) setNotice({ kind: "ok", text: "scout dispatched — watching public sources" });
              });
              setTab("activity");
            }}
          >
            {state.scout.running ? "scanning…" : "run scout"}
          </button>
          <button className="btn ghost" onClick={() => setShowSettings(true)}>
            settings
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              resetAutocompleteClient();
              void signOut().then(() => loadSession().then(setSession));
            }}
          >
            sign out
          </button>
        </div>
      </header>

      <div className="stats">
        <Stat label="discovered" value={String(metrics.discovered)} sub={`${metrics.qualified} qualified · ${metrics.rejected} rejected`} />
        <Stat
          label="awaiting you"
          value={String(metrics.awaiting)}
          sub={`${money(metrics.awaitingValue, true)} to approve`}
          highlight={metrics.awaiting > 0}
        />
        <Stat label="open pipeline" value={money(metrics.pipeline, true)} sub="priced, not won" />
        <Stat label="invoiced" value={money(metrics.approvedValue, true)} sub="sent to clients" />
        <Stat label="collected" value={money(metrics.collected, true)} sub={`${metrics.paidCount} paid`} tone={metrics.collected > 0 ? "good" : undefined} />
      </div>

      {model !== "ok" ? (
        <div className={`engine-banner${model === "unavailable" ? " bad" : ""}`}>
          <span className="engine-banner-tag">{model === "unavailable" ? "model error" : "heuristic + template"}</span>
          <span className="engine-banner-text">
            {state.settings.keyState === "placeholder"
              ? "The analyst is keyword-scoring and the producer is writing template scaffolds: .env still holds the placeholder key. Replace OPENAI_API_KEY with your real key, then restart with npm start."
              : model === "unavailable"
                ? "A key is set but the last model call failed, so the chain fell back to heuristics. Open Settings → Test model to see the exact error."
                : "No model key, so analysis is keyword-based and drafts are template scaffolds. Add OPENAI_API_KEY to .env and restart with npm start to have the agents write real output."}
          </span>
          <button className="mini" onClick={() => setShowSettings(true)}>
            open settings
          </button>
        </div>
      ) : null}

      <main className="grid">
        <aside className="rail">
          <div className="rail-tabs">
            <button className={tab === "opps" ? "on" : ""} onClick={() => setTab("opps")}>
              opportunities <span>{state.opportunities.length}</span>
            </button>
            <button className={tab === "activity" ? "on" : ""} onClick={() => setTab("activity")}>
              activity <span>{state.activity.length}</span>
            </button>
          </div>

          {tab === "opps" ? (
            <>
              <div className="rail-tools">
                <input
                  className="search"
                  placeholder="filter by title, org, tag…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="sort">
                  <button className={sort === "new" ? "on" : ""} onClick={() => setSort("new")}>
                    newest
                  </button>
                  <button className={sort === "score" ? "on" : ""} onClick={() => setSort("score")}>
                    score
                  </button>
                </div>
              </div>

              <div className="filters">
                {(["all", "live", "awaiting", "won", "rejected"] as Filter[]).map((f) => (
                  <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                    {f} <span>{filterCounts[f]}</span>
                  </button>
                ))}
              </div>

              <div className="opp-list">
                {visible.length === 0 ? (
                  <div className="rail-empty">
                    <p>Nothing here yet.</p>
                    <p className="muted">
                      {state.opportunities.length
                        ? "No listing matches this filter."
                        : "Run the scout and the agent chain does the rest — discovery, scoring, planning, drafting, pricing."}
                    </p>
                  </div>
                ) : (
                  visible.map((opp) => {
                    const score = opp.analysis?.composite;
                    const payout = opp.proposal?.priceUsd ?? opp.analysis?.estPayoutUsd ?? opp.payoutHintUsd;
                    return (
                      <button
                        key={opp.id}
                        className={`opp${selected?.id === opp.id ? " active" : ""}`}
                        onClick={() => setExplicitId(opp.id)}
                      >
                        <div className="opp-top">
                          <StatusChip status={opp.status} />
                          <span className={`src src-${opp.source}`}>{SOURCE_LABEL[opp.source] ?? opp.source}</span>
                          {opp.running ? <span className="pulse small" /> : null}
                          <span className="opp-time">{timeAgo(opp.discoveredAt)}</span>
                        </div>
                        <div className="opp-title">{opp.title}</div>
                        <div className="opp-meta">
                          <span className="trunc">{opp.org}</span>
                          <span className="opp-pay">{money(payout, true)}</span>
                          {score !== undefined ? <span className={`opp-score ${tone(score)}`}>{score}</span> : null}
                        </div>
                        <div className="bar-mini">
                          <i className={score !== undefined ? tone(score) : ""} style={{ width: `${score ?? 0}%` }} />
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <div className="activity-pane">
              <div className="scout-block">
                <div className="scout-head">
                  <span>scout console</span>
                  <span className={state.scout.running ? "live" : ""}>
                    {state.scout.running ? "scanning" : state.scout.lastRunAt ? `last ${timeAgo(state.scout.lastRunAt)}` : "idle"}
                  </span>
                </div>
                <pre className="scout-log">
                  {state.scout.logs.length
                    ? state.scout.logs.slice(-16).map((l, i) => (
                        <div key={i}>
                          <span className="log-t">{clock(l.t)}</span> {l.msg}
                        </div>
                      ))
                    : "no scans yet — hit run scout"}
                </pre>
              </div>

              <div className="feed">
                {state.activity.length === 0 ? (
                  <div className="rail-empty">
                    <p className="muted">Agent and human actions will appear here.</p>
                  </div>
                ) : (
                  state.activity.map((item) => (
                    <button
                      key={item.id}
                      className={`feed-item k-${item.kind}`}
                      onClick={() => {
                        if (item.oppId) {
                          setExplicitId(item.oppId);
                          setTab("opps");
                        }
                      }}
                    >
                      <span className="feed-dot" />
                      <span className="feed-text">{item.text}</span>
                      <span className="feed-time">{timeAgo(item.at)}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </aside>

        <div className="stage">
          {selected ? (
            <Detail opp={selected} act={act} pending={pending} />
          ) : (
            <div className="empty">
              <div className="empty-inner">
                <span className="mark large" aria-hidden />
                <h1>The pipeline is idle</h1>
                <p>
                  The scout searches {activeSources} public source{activeSources === 1 ? "" : "s"} for paid work. Each
                  listing is scored for machine-fit and payment risk, then a chain of five agents plans the work,
                  writes the deliverable, reviews it and drafts the invoice — stopping at your approval.
                </p>
                <button className="btn primary" onClick={() => void act("POST", "/api/scout", {}, "scout")}>
                  run the scout
                </button>
                <p className="muted small">
                  Money always settles in your own account. The console never sends messages or moves funds.
                </p>
              </div>
            </div>
          )}
        </div>
      </main>

      {showSettings && draft ? (
        <div className="overlay" onClick={() => setShowSettings(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <header>
              <h2>Settings</h2>
              <button className="mini" onClick={() => setShowSettings(false)}>
                close
              </button>
            </header>

            <div className="sheet-body">
              <div className={`model-card ${model === "ok" ? "ok" : "warn"}`}>
                <b>
                  {model === "ok"
                    ? `model connected · ${state.settings.modelName}`
                    : state.settings.keyState === "placeholder"
                      ? "heuristic + template · placeholder key"
                      : model === "unavailable"
                        ? "heuristic + template · model unreachable"
                        : "heuristic + template · no key"}
                </b>
                <p>
                  {state.settings.keyState === "set"
                    ? "The analyst, producer and closer call the model for every listing. Outputs are still gated at your approval before anything leaves the building."
                    : state.settings.keyState === "placeholder"
                      ? ".env still contains the placeholder value, so the analyst is keyword-scoring and the producer and closer are writing templates. Replace OPENAI_API_KEY and restart — .env is only read at startup."
                      : "No key in .env. Analysis falls back to keyword scoring and drafts fall back to templates until you add OPENAI_API_KEY."}
                </p>
                <div className="model-actions">
                  <code>.env · OPENAI_API_KEY</code>
                  {state.settings.keyState === "set" ? (
                    <button className="mini" disabled={pending === "model-test"} onClick={() => void testModel()}>
                      {pending === "model-test" ? "testing…" : "test model"}
                    </button>
                  ) : null}
                </div>
                {modelTest ? (
                  <p className={`test-result ${modelTest.ok ? "good" : "bad"}`}>{modelTest.text}</p>
                ) : null}
              </div>

              <div className={`model-card ${github?.authenticated ? "ok" : "warn"}`}>
                <b>
                  {github === null
                    ? "checking GitHub access"
                    : github.authenticated
                      ? "GitHub · authenticated"
                      : "GitHub · unauthenticated"}
                </b>
                <p>
                  {github?.authenticated
                    ? "Tree and file reads use GITHUB_TOKEN — 5,000 an hour, enough to look up the definitions a patch calls."
                    : "Anonymous reads: 60 an hour, too few to reach the definitions a patch calls, so patch reviews fail on unverified identifiers."}
                </p>
                <div className="model-actions">
                  <code>.env · GITHUB_TOKEN</code>
                  {github && !github.authenticated ? (
                    <a className="mini" href={github.tokenUrl} target="_blank" rel="noreferrer">
                      create token
                    </a>
                  ) : null}
                </div>
              </div>

              <label className="field">
                <span>payment handle (shown on invoices)</span>
                <input
                  value={draft.paymentHandle}
                  placeholder="stripe.com/pay/… or paypal.me/…"
                  onChange={(e) => setDraft({ ...draft, paymentHandle: e.target.value })}
                />
              </label>

              <label className="field">
                <span>minimum payout to dispatch (USD)</span>
                <input
                  type="number"
                  min={0}
                  value={draft.minPayoutUsd}
                  onChange={(e) => setDraft({ ...draft, minPayoutUsd: Number(e.target.value) })}
                />
              </label>

              <div className="field">
                <span>sources</span>
                <div className="toggles">
                  {SOURCES.map((s) => (
                    <label className="toggle" key={s.key}>
                      <input
                        type="checkbox"
                        checked={draft.sources[s.key]}
                        onChange={(e) =>
                          setDraft({ ...draft, sources: { ...draft.sources, [s.key]: e.target.checked } })
                        }
                      />
                      <div>
                        <b>{s.label}</b>
                        <em>{s.note}</em>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <label className="toggle inline">
                <input
                  type="checkbox"
                  checked={draft.autopilot}
                  onChange={(e) => setDraft({ ...draft, autopilot: e.target.checked })}
                />
                <div>
                  <b>Autopilot</b>
                  <em>after a scan, run the chain on the five highest-value listings automatically</em>
                </div>
              </label>

              <p className="hint">
                The chain stops at “awaiting you”. Approving issues an invoice number; nothing is emailed, posted or
                paid out by this console.
              </p>
            </div>

            <footer>
              <button
                className="btn primary"
                disabled={pending === "save-settings"}
                onClick={() =>
                  void act("PATCH", "/api/settings", draft, "save-settings").then((ok) => {
                    if (ok) {
                      setNotice({ kind: "ok", text: "settings saved" });
                      setShowSettings(false);
                    }
                  })
                }
              >
                {pending === "save-settings" ? "saving…" : "save settings"}
              </button>
            </footer>
          </div>
        </div>
      ) : null}

      {notice ? <div className={`toast ${notice.kind}`}>{notice.text}</div> : null}
    </div>
  );
}

function Stat({
  label,
  value,
  sub,
  tone,
  highlight,
}: {
  label: string;
  value: string;
  sub: string;
  tone?: "good";
  highlight?: boolean;
}) {
  return (
    <div className={`stat${highlight ? " highlight" : ""}${tone ? ` ${tone}` : ""}`}>
      <span className="stat-label">{label}</span>
      <b className="stat-value">{value}</b>
      <span className="stat-sub">{sub}</span>
    </div>
  );
}
