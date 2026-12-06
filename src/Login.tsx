import { useState } from "react";
import { createAccount, signIn, type SessionInfo } from "./auth";

const MESSAGES: Record<string, string> = {
  invalid_credentials: "wrong password",
  password_too_short: "use at least 12 characters",
  too_many_attempts: "too many attempts — wait a few minutes",
  already_configured: "this console already has a password — sign in instead",
  origin_not_allowed: "open the console at http://localhost:3000 and try again",
  network_error: "could not reach the console server",
};

export function Login({
  initialized,
  onSignedIn,
}: {
  initialized: boolean;
  onSignedIn: (session: SessionInfo) => void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    if (!initialized) {
      if (password.length < 12) {
        setError("use at least 12 characters");
        return;
      }
      if (password !== confirm) {
        setError("the two passwords differ");
        return;
      }
    }

    setBusy(true);
    const result = initialized ? await signIn(password) : await createAccount(password);
    setBusy(false);

    if (!result.ok) {
      setError(MESSAGES[result.error] ?? result.error.replace(/_/g, " "));
      return;
    }
    setPassword("");
    setConfirm("");
    onSignedIn(result.session);
  }

  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={submit}>
        <div className="brand">
          <span className="mark" aria-hidden />
          <div>
            <b>AUTONOME</b>
            <em>{initialized ? "operator sign-in" : "set the operator password"}</em>
          </div>
        </div>

        <p className="login-copy">
          {initialized
            ? "One operator runs this console. Signing in is what lets the server mint Autocomplete sessions for you — there is no anonymous path to one."
            : "First run: choose the password for this console. It is stored as a scrypt hash in data/auth.json, which is gitignored and readable only by your user."}
        </p>

        <label className="field">
          <span>password</span>
          <input
            type="password"
            autoComplete={initialized ? "current-password" : "new-password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
          />
        </label>

        {!initialized ? (
          <label className="field">
            <span>repeat password</span>
            <input
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </label>
        ) : null}

        {error ? (
          <p className="login-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="btn primary" type="submit" disabled={busy || password.length === 0}>
          {busy ? "…" : initialized ? "sign in" : "create password"}
        </button>

        <p className="hint">
          {initialized
            ? "Five wrong tries pause sign-in for a few minutes. Sessions last 12 hours and end when the server restarts."
            : "There is no reset link: this file is the account. Delete data/auth.json to start over — that also revokes nothing at Autocomplete, it only forgets the local login."}
        </p>
      </form>
    </div>
  );
}
