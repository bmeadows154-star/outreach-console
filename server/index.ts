import { envFilePresent } from "./env.ts";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import type { AppState, Settings } from "../shared/types.ts";
import {
  approveOpp,
  isBusy,
  markDelivered,
  markPaid,
  rejectOpp,
  runChain,
  runRework,
  runScout,
  runStage,
  scoutBusy,
} from "./agents.ts";
import {
  broadcast,
  findOpp,
  getState,
  logActivity,
  mutate,
  pingSubscribers,
  subscribe,
  unsubscribe,
} from "./store.ts";
import { callModel, hasKey, keyState, modelName, resetCooldown } from "./llm.ts";
import { GITHUB_TOKEN_URL, githubAuthenticated } from "./repo.ts";
import { nowIso, tidy } from "./util.ts";
import {
  MIN_PASSWORD_LENGTH,
  SESSION_COOKIE,
  clearAttempts,
  clearSessionCookie,
  createOperator,
  createSession,
  csrfTokenMatches,
  destroySession,
  isConfigured,
  opaqueUserId,
  readCookie,
  readSession,
  recordFailedAttempt,
  sessionCookie,
  tooManyAttempts,
  verifyOperator,
  type Session,
} from "./auth.ts";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = "0.0.0.0";
const ROOT = process.cwd();
const STAGES = ["analyst", "planner", "producer", "reviewer", "closer"] as const;
type Stage = (typeof STAGES)[number];

const app = express();
app.use(express.json({ limit: "1mb" }));

app.use((req, _res, next) => {
  if (req.path.startsWith("/api/")) {
    console.log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${req.path}`);
  }
  next();
});

/* ------------------------------------------------------- operator sign-in --- */

/**
 * Same-origin guard for the routes that mint a session (they have no CSRF token
 * yet). Compares the Origin's host to the Host we served: the scheme is not
 * usable here because Express reports `http` behind a TLS-terminating proxy, and
 * the browser's Origin header cannot be forged by another site in the first place.
 */
function sameOrigin(req: express.Request): boolean {
  const origin = req.get("origin");
  const host = req.get("host");
  if (origin && host) {
    try {
      if (new URL(origin).host === host) return true;
    } catch {
      return false;
    }
  }
  // A reverse proxy can rewrite Host to the upstream address (the preview tunnel
  // here does), so fall back to the browser's own fetch metadata. Pages cannot
  // set Sec-Fetch-Site themselves: a cross-site request always reports cross-site
  // or same-site, never same-origin.
  return req.get("sec-fetch-site") === "same-origin";
}

function currentSession(req: express.Request): { token: string | null; session: Session | null } {
  const token = readCookie(req.headers.cookie, SESSION_COOKIE);
  return { token, session: readSession(token) };
}

function sessionPayload(session: Session) {
  return {
    authenticated: true as const,
    initialized: true,
    // Short public handle only; the raw record ID never leaves the server.
    user: { id: opaqueUserId(session.userId).slice(0, 12) },
    csrfToken: session.csrf,
    expiresAt: new Date(session.expiresAt).toISOString(),
  };
}

/** TLS usually terminates at a proxy here, which sets x-forwarded-proto. */
function isSecureRequest(req: express.Request): boolean {
  return req.secure || req.get("x-forwarded-proto") === "https";
}

function startSession(req: express.Request, res: express.Response, userId: string) {
  const created = createSession(userId);
  res.setHeader("Set-Cookie", sessionCookie(created.token, isSecureRequest(req)));
  return sessionPayload({ userId, csrf: created.csrf, expiresAt: created.expiresAt });
}

/**
 * Gate for anything that acts as the operator: same-origin, a live session
 * cookie, and the per-session CSRF token echoed back in a header.
 */
const requireOperatorWrite: express.RequestHandler = (req, res, next) => {
  if (!sameOrigin(req)) {
    res.status(403).json({ error: "origin_not_allowed" });
    return;
  }
  const { session } = currentSession(req);
  if (!session) {
    res.status(401).json({ error: "sign_in_required" });
    return;
  }
  if (!csrfTokenMatches(session, req.get("x-csrf-token"))) {
    res.status(403).json({ error: "csrf_failed" });
    return;
  }
  res.locals.session = session;
  next();
};

/**
 * Gate for the reads that expose operator drafts. A read cannot echo a CSRF
 * token (the event stream cannot set headers at all), so this asks only for a
 * live session cookie. The cookie is SameSite=Strict and no CORS headers are
 * sent, so another origin can neither attach it nor read the reply; writes
 * still need the session and the CSRF header both.
 */
const requireOperatorRead: express.RequestHandler = (req, res, next) => {
  const { token, session } = currentSession(req);
  if (!session || !token) {
    res.status(401).json({ error: "sign_in_required" });
    return;
  }
  res.locals.session = session;
  res.locals.sessionToken = token;
  next();
};

/**
 * Close handles for the open event streams, keyed by the session that opened
 * them: signing out ends that session's streams at once rather than leaving a
 * live feed of drafts running into a signed-out browser.
 */
const openStreams = new Map<string, Set<() => void>>();

function trackStream(token: string, close: () => void): () => void {
  const group = openStreams.get(token) ?? new Set<() => void>();
  group.add(close);
  openStreams.set(token, group);
  return () => {
    group.delete(close);
    if (group.size === 0) openStreams.delete(token);
  };
}

function endStreamsFor(token: string | null): void {
  if (!token) return;
  const group = openStreams.get(token);
  if (!group) return;
  for (const close of [...group]) close();
}

/**
 * Default deny for writes. Registering the guard once, ahead of the routes,
 * means a mutating endpoint cannot be added (or forget its middleware) without
 * an operator session. Only the two routes that establish a session are open;
 * everything else — model test, scout, chain runs, approve/deliver/paid/reject,
 * settings, draft edits, autocomplete sessions and logout — fails closed with
 * 401/403. Reads of drafts go through requireOperatorRead; health stays open
 * because it carries no opportunity or draft data.
 */
const OPEN_WRITES = new Set(["/api/auth/setup", "/api/auth/login"]);

app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  if (req.method === "GET" || req.method === "HEAD") return next();
  // Express matches a route with or without a trailing slash, so normalise here
  // too; otherwise /api/auth/setup/ would be gated and first-run setup would 401.
  const normalized = req.path.length > 1 && req.path.endsWith("/") ? req.path.slice(0, -1) : req.path;
  if (OPEN_WRITES.has(normalized)) return next();
  requireOperatorWrite(req, res, next);
});

app.get("/api/auth/session", (req, res) => {
  res.set("Cache-Control", "no-store");
  const { session } = currentSession(req);
  if (!session) {
    res.json({
      authenticated: false,
      initialized: isConfigured(),
      user: null,
      csrfToken: null,
      expiresAt: null,
    });
    return;
  }
  res.json(sessionPayload(session));
});

app.post("/api/auth/setup", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!sameOrigin(req)) {
    res.status(403).json({ error: "origin_not_allowed" });
    return;
  }
  if (isConfigured()) {
    res.status(409).json({ error: "already_configured" });
    return;
  }
  const ip = req.ip ?? "local";
  const wait = tooManyAttempts(ip);
  if (wait) {
    res.status(429).json({ error: "too_many_attempts", retry_after_seconds: wait });
    return;
  }
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const result = createOperator(password);
  if (!result.ok) {
    recordFailedAttempt(ip);
    res
      .status(result.error === "already_configured" ? 409 : 400)
      .json({ error: result.error, min_length: MIN_PASSWORD_LENGTH });
    return;
  }
  clearAttempts(ip);
  res.json(startSession(req, res, result.userId));
});

app.post("/api/auth/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!sameOrigin(req)) {
    res.status(403).json({ error: "origin_not_allowed" });
    return;
  }
  const ip = req.ip ?? "local";
  const wait = tooManyAttempts(ip);
  if (wait) {
    res.status(429).json({ error: "too_many_attempts", retry_after_seconds: wait });
    return;
  }
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const record = verifyOperator(password);
  if (!record) {
    recordFailedAttempt(ip);
    res.status(401).json({ error: "invalid_credentials" });
    return;
  }
  clearAttempts(ip);
  res.json(startSession(req, res, record.userId));
});

app.post("/api/auth/logout", requireOperatorWrite, (req, res) => {
  res.set("Cache-Control", "no-store");
  const { token } = currentSession(req);
  destroySession(token);
  // End this session's event streams now: the next keep-alive would otherwise
  // keep pushing drafts to a browser that has just signed out.
  endStreamsFor(token);
  res.setHeader("Set-Cookie", clearSessionCookie());
  res.json({ ok: true });
});

/**
 * Browser session broker for Autocomplete. The token is minted for the signed-in
 * operator only: the user ID comes from the password record, never the request.
 */
app.post("/api/autocomplete-session", requireOperatorWrite, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const session = res.locals.session as Session;

  const apiKey = process.env.AUTOCOMPLETE_API_KEY?.trim();
  const websiteOrigin = process.env.AUTOCOMPLETE_WEBSITE_ORIGIN?.trim();
  if (!apiKey || !websiteOrigin) {
    res.status(503).json({ error: "autocomplete_not_configured" });
    return;
  }
  if (req.get("origin") !== websiteOrigin) {
    res.status(403).json({ error: "origin_not_allowed" });
    return;
  }

  const startedAt = performance.now();
  try {
    const upstream = await fetch("https://autocomplete.dev/v1/browser-sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ user_id: opaqueUserId(session.userId), origin: websiteOrigin }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });

    if (!upstream.ok) {
      res.status(upstream.status === 429 ? 429 : 502).json({ error: "autocomplete_unavailable" });
      return;
    }

    const body = (await upstream.json()) as {
      token?: unknown;
      expires_at?: unknown;
      expires_in?: unknown;
    };
    const { token, expires_at: expiresAt } = body;
    if (
      typeof token !== "string" ||
      !token ||
      typeof expiresAt !== "number" ||
      !Number.isInteger(expiresAt) ||
      expiresAt <= 0 ||
      expiresAt > Number.MAX_SAFE_INTEGER
    ) {
      res.status(502).json({ error: "invalid_session_response" });
      return;
    }

    // Prefer the upstream lifetime, minus the time already spent on this request.
    let expiresIn = expiresAt - Math.floor(Date.now() / 1000);
    if (typeof body.expires_in === "number" && Number.isFinite(body.expires_in)) {
      expiresIn = body.expires_in - (performance.now() - startedAt) / 1000;
    }

    res.json({ token, expires_at: expiresAt, expires_in: Math.max(0, Math.round(expiresIn)) });
  } catch {
    res.status(502).json({ error: "autocomplete_unavailable" });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    model: { configured: hasKey(), keyState: keyState(), name: modelName(), envFile: envFilePresent },
    github: { authenticated: githubAuthenticated(), tokenUrl: GITHUB_TOKEN_URL },
    scoutRunning: scoutBusy(),
    at: nowIso(),
  });
});

app.get("/api/state", requireOperatorRead, (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ state: getState(), generatedAt: nowIso() });
});

app.get("/api/events", requireOperatorRead, (req, res) => {
  const token = res.locals.sessionToken as string;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(`retry: 2000\n`);
  res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`);
  const sub = { write: (chunk: string) => res.write(chunk), end: () => res.end() };
  subscribe(sub);
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    unsubscribe(sub);
    untrack();
    if (!res.writableEnded) res.end();
  };
  const untrack = trackStream(token, close);
  req.on("close", close);
});

app.post("/api/model/test", async (_req, res) => {
  if (!hasKey()) {
    return res.status(400).json({
      ok: false,
      error:
        keyState() === "placeholder"
          ? "OPENAI_API_KEY is still the placeholder in .env — replace it and restart the server"
          : "No OPENAI_API_KEY found. Add it to .env and restart the server",
    });
  }
  resetCooldown();
  const result = await callModel(
    "You are a connectivity probe for an agent pipeline.",
    "Reply with exactly one word: ready",
    24,
  );
  mutate((s) => {
    s.settings.modelStatus = result.ok ? "ok" : "unavailable";
    s.settings.keyState = keyState();
    s.settings.modelName = modelName();
  });
  logActivity(
    result.ok ? "agent" : "error",
    result.ok ? `Model reachable · ${modelName()}` : `Model test failed: ${result.error}`,
  );
  if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
  res.json({ ok: true, model: modelName(), sample: tidy(result.text, 80) });
});

app.post("/api/scout", (_req, res) => {
  if (scoutBusy()) return res.status(409).json({ error: "scout already running" });
  void runScout();
  res.json({ started: true });
});

app.post("/api/opportunities/:id/run", (req, res) => {
  const id = req.params.id;
  const opp = findOpp(id);
  if (!opp) return res.status(404).json({ error: "unknown opportunity" });
  if (isBusy(id)) return res.status(409).json({ error: "chain already running" });

  const requested = String(req.body?.stage ?? "chain");
  if (requested === "chain") {
    if (opp.status === "approved" || opp.status === "delivered" || opp.status === "paid") {
      return res.status(400).json({ error: "chain is closed for this opportunity" });
    }
    // Resuming from a later stage keeps the analyst verdict and plan, and still
    // runs through the review gate and the rework pass.
    const from = String(req.body?.from ?? "analyst");
    if (!STAGES.includes(from as Stage)) {
      return res.status(400).json({ error: `from must be one of ${STAGES.join(", ")}` });
    }
    void runChain(id, from as Stage, true);
    return res.json({ started: "chain", from });
  }
  if (requested === "rework") {
    if (opp.review?.pass) return res.status(400).json({ error: "the review passed — there is nothing to rework" });
    if (!opp.review?.issues.length) return res.status(400).json({ error: "no failed review with issues to rework" });
    void runRework(id);
    return res.json({ started: "rework" });
  }
  if (!STAGES.includes(requested as Stage)) {
    return res.status(400).json({ error: `stage must be one of ${STAGES.join(", ")}, rework` });
  }
  void runStage(id, requested as Stage);
  res.json({ started: requested });
});

app.patch("/api/opportunities/:id", requireOperatorWrite, (req, res) => {
  const opp = findOpp(req.params.id);
  if (!opp) return res.status(404).json({ error: "unknown opportunity" });
  const { proposalBody, deliverableBody, notes } = req.body ?? {};
  mutate(() => {
    if (typeof proposalBody === "string" && opp.proposal && proposalBody.length <= 8000) {
      opp.proposal.body = proposalBody;
    }
    if (typeof deliverableBody === "string" && opp.deliverable && deliverableBody.length <= 60_000) {
      opp.deliverable.body = deliverableBody;
    }
    if (typeof notes === "string") opp.notes = notes.slice(0, 2000);
  });
  logActivity("human", `Edited ${tidy(opp.title, 50)}`, opp.id);
  res.json({ ok: true });
});

app.post("/api/opportunities/:id/approve", (req, res) => {
  const ok = approveOpp(req.params.id);
  if (!ok) return res.status(409).json({ error: "only opportunities awaiting approval can be invoiced" });
  res.json({ ok: true });
});

app.post("/api/opportunities/:id/deliver", (req, res) => {
  const ok = markDelivered(req.params.id);
  if (!ok) return res.status(409).json({ error: "only invoiced opportunities can be marked delivered" });
  res.json({ ok: true });
});

app.post("/api/opportunities/:id/paid", (req, res) => {
  const ok = markPaid(req.params.id, typeof req.body?.method === "string" ? req.body.method : undefined);
  if (!ok) return res.status(409).json({ error: "nothing collectable on this opportunity" });
  res.json({ ok: true });
});

app.post("/api/opportunities/:id/reject", (req, res) => {
  const ok = rejectOpp(req.params.id, typeof req.body?.reason === "string" ? req.body.reason : "");
  if (!ok) return res.status(404).json({ error: "unknown opportunity" });
  res.json({ ok: true });
});

app.patch("/api/settings", (req, res) => {
  const body = (req.body ?? {}) as Partial<Settings>;
  mutate((s: AppState) => {
    if (typeof body.autopilot === "boolean") s.settings.autopilot = body.autopilot;
    if (typeof body.minPayoutUsd === "number" && body.minPayoutUsd >= 0) {
      s.settings.minPayoutUsd = Math.min(100_000, Math.round(body.minPayoutUsd));
    }
    if (typeof body.priceRateUsd === "number" && body.priceRateUsd > 0) {
      s.settings.priceRateUsd = Math.min(1000, Math.round(body.priceRateUsd));
    }
    if (typeof body.paymentHandle === "string") s.settings.paymentHandle = body.paymentHandle.slice(0, 200);
    if (body.sources && typeof body.sources === "object") {
      for (const key of ["github", "hn"] as const) {
        if (typeof body.sources[key] === "boolean") s.settings.sources[key] = body.sources[key]!;
      }
    }
    s.settings.modelName = modelName();
    s.settings.keyState = keyState();
    s.settings.modelStatus = hasKey() ? s.settings.modelStatus : "unset";
  });
  res.json({ ok: true, settings: getState().settings });
});

// keep-alive comments so proxies do not drop the SSE stream; also the sweep
// that ends a stream whose session expired before its browser reported the 401
setInterval(() => {
  pingSubscribers();
  for (const token of [...openStreams.keys()]) {
    if (!readSession(token)) endStreamsFor(token);
  }
}, 25_000);

// Unknown API routes must not fall through to the SPA shell.
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "unknown endpoint" });
});

const isProduction = process.env.NODE_ENV === "production";

if (isProduction) {
  // Production: serve the prebuilt bundle. No Vite, no dev dependencies needed.
  const dist = path.join(ROOT, "dist");
  if (!fs.existsSync(path.join(dist, "index.html"))) {
    console.error("dist/index.html is missing — run `npm run build` before starting in production");
    process.exit(1);
  }
  app.use(
    express.static(dist, {
      index: false,
      maxAge: "1h",
      setHeaders(res, filePath) {
        if (filePath.endsWith("index.html")) res.setHeader("cache-control", "no-store");
      },
    }),
  );
  app.get("*", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.sendFile(path.join(dist, "index.html"));
  });
  console.log("serving production build from dist/");
} else {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    root: ROOT,
    appType: "custom",
    server: {
      middlewareMode: true,
      host: HOST,
      allowedHosts: (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? "")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean),
    },
  });

  app.use(vite.middlewares);

  app.use(async (req, res, next) => {
    if (req.method !== "GET") return next();
    try {
      const template = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
      const html = await vite.transformIndexHtml(req.originalUrl, template);
      res.status(200).set({ "content-type": "text/html" }).end(html);
    } catch (err) {
      vite.ssrFixStacktrace(err as Error);
      next(err);
    }
  });
  console.log("vite dev middleware enabled");
}

const server = http.createServer(app);
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  console.log(`Autonome console listening on http://${HOST}:${PORT}`);
  console.log(`env file: ${envFilePresent ? ".env loaded" : "none (copy .env.example to .env)"}`);
  console.log(
    `model engine: ${
      keyState() === "set"
        ? `${modelName()} via ${process.env.OPENAI_BASE_URL?.trim() || "freebuff.com/api/v1/paid"}`
        : `heuristic + template (OPENAI_API_KEY ${keyState() === "placeholder" ? "is still a placeholder" : "is not set"})`
    }`,
  );
  console.log(
    `github reads: ${
      githubAuthenticated()
        ? "authenticated · 5,000 requests/hour"
        : `unauthenticated · 60 requests/hour — set GITHUB_TOKEN in .env (create one at ${GITHUB_TOKEN_URL})`
    }`,
  );
  setTimeout(broadcast, 50);
});

process.on("SIGTERM", () => {
  // SSE subscribers keep connections open forever, so server.close() would never
  // call back. Drop the sockets and force the exit so a restart cannot leave a
  // stale process holding the port (and Vite's HMR socket).
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 1500).unref();
});
