/**
 * Browser side of the operator sign-in.
 *
 * The CSRF token lives in memory only: it is never written to localStorage or a
 * cookie the scripts can read, so a reload asks the server who we are and picks
 * up a fresh token with the session.
 */

export type SessionInfo = {
  authenticated: boolean;
  initialized: boolean;
  user: { id: string } | null;
  csrfToken: string | null;
  expiresAt: string | null;
};

let csrfToken: string | null = null;

export function csrf(): string | null {
  return csrfToken;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function loadSession(): Promise<SessionInfo> {
  const res = await fetch("/api/auth/session", { cache: "no-store", credentials: "same-origin" });
  const data = (await readJson(res)) as unknown as SessionInfo;
  csrfToken = typeof data.csrfToken === "string" ? data.csrfToken : null;
  return data;
}

type AuthResult = { ok: true; session: SessionInfo } | { ok: false; error: string };

async function postAuth(path: string, password: string): Promise<AuthResult> {
  try {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = await readJson(res);
    if (!res.ok) {
      return { ok: false, error: typeof data.error === "string" ? data.error : `request failed (${res.status})` };
    }
    const session = data as unknown as SessionInfo;
    csrfToken = session.csrfToken;
    return { ok: true, session };
  } catch {
    return { ok: false, error: "network_error" };
  }
}

export function signIn(password: string): Promise<AuthResult> {
  return postAuth("/api/auth/login", password);
}

export function createAccount(password: string): Promise<AuthResult> {
  return postAuth("/api/auth/setup", password);
}

export async function signOut(): Promise<void> {
  const token = csrfToken;
  csrfToken = null;
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: token ? { "x-csrf-token": token } : {},
    });
  } catch {
    /* the local token is already gone; the server session expires on its own */
  }
}

/**
 * Session broker for the Autocomplete SDK. The API key stays on the server; this
 * only ever returns a short-lived browser token.
 */
export async function autocompleteSession(): Promise<{
  token: string;
  expires_at: number;
  expires_in?: number;
}> {
  const res = await fetch("/api/autocomplete-session", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: csrfToken ? { "x-csrf-token": csrfToken } : {},
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`autocomplete session unavailable (${res.status})`);

  const data = await readJson(res);
  if (typeof data.token !== "string" || !data.token || typeof data.expires_at !== "number") {
    throw new Error("autocomplete session malformed");
  }
  return {
    token: data.token,
    expires_at: data.expires_at,
    ...(typeof data.expires_in === "number" ? { expires_in: data.expires_in } : {}),
  };
}
