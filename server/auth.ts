import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Single-operator sign-in for the console.
 *
 * There are no accounts to register and no email: the operator sets one
 * password on first run, we store only a scrypt hash, and every browser session
 * carries a separate random token. Nothing here identifies a customer, and no
 * value is ever accepted from the browser to say who the user is — the user ID
 * comes from the password record on disk.
 */

const DATA_DIR = path.join(process.cwd(), "data");
const AUTH_FILE = path.join(DATA_DIR, "auth.json");

export const SESSION_COOKIE = "autonome_session";
export const MIN_PASSWORD_LENGTH = 12;

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const SCRYPT_KEYLEN = 64;

type OperatorRecord = {
  userId: string;
  salt: string;
  hash: string;
  createdAt: string;
  updatedAt: string;
};

export type Session = { userId: string; csrf: string; expiresAt: number };

// Sessions live in this process only: a restart signs the operator out, which is
// the behaviour a local console should have.
const sessions = new Map<string, Session>();
const attempts = new Map<string, { count: number; resetAt: number }>();

function keyFor(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function readRecord(): OperatorRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")) as Partial<OperatorRecord>;
    if (
      typeof parsed.userId !== "string" ||
      typeof parsed.salt !== "string" ||
      typeof parsed.hash !== "string"
    ) {
      return null;
    }
    return parsed as OperatorRecord;
  } catch {
    return null;
  }
}

export function isConfigured(): boolean {
  return readRecord() !== null;
}

function hashPassword(password: string, saltHex: string): string {
  const salt = Buffer.from(saltHex, "hex");
  return crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString("hex");
}

export function createOperator(
  password: string,
): { ok: true; userId: string } | { ok: false; error: string } {
  if (password.length < MIN_PASSWORD_LENGTH) return { ok: false, error: "password_too_short" };
  if (isConfigured()) return { ok: false, error: "already_configured" };

  const salt = crypto.randomBytes(16).toString("hex");
  const now = new Date().toISOString();
  const record: OperatorRecord = {
    userId: crypto.randomUUID(),
    salt,
    hash: hashPassword(password, salt),
    createdAt: now,
    updatedAt: now,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE);
  fs.chmodSync(AUTH_FILE, 0o600);

  return { ok: true, userId: record.userId };
}

export function verifyOperator(password: string): OperatorRecord | null {
  const record = readRecord();
  if (!record) return null;

  const candidate = Buffer.from(hashPassword(password, record.salt), "hex");
  const stored = Buffer.from(record.hash, "hex");
  if (candidate.length !== stored.length) return null;
  if (!crypto.timingSafeEqual(candidate, stored)) return null;
  return record;
}

export function createSession(userId: string): { token: string; csrf: string; expiresAt: number } {
  const token = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + SESSION_TTL_MS;
  sessions.set(keyFor(token), { userId, csrf, expiresAt });
  return { token, csrf, expiresAt };
}

export function readSession(token: string | null): Session | null {
  if (!token || token.length > 200) return null;
  const key = keyFor(token);
  const session = sessions.get(key);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(key);
    return null;
  }
  return session;
}

export function destroySession(token: string | null): void {
  if (token) sessions.delete(keyFor(token));
}

export function csrfTokenMatches(session: Session, header: string | undefined): boolean {
  if (typeof header !== "string" || header.length === 0) return false;
  // Compare byte lengths, not string lengths: timingSafeEqual throws on a
  // mismatch, and a non-ASCII header of the "right" UTF-16 length would throw
  // an unhandled error instead of answering 403.
  const given = Buffer.from(header, "utf8");
  const expected = Buffer.from(session.csrf, "utf8");
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

/** Stable, non-reversible ID for third-party services. Never the raw record ID. */
export function opaqueUserId(userId: string): string {
  return crypto.createHash("sha256").update(userId).digest("hex");
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // A malformed escape ("%", "%zz") must read as a bad cookie and be
      // treated as signed out, not throw a 500 out of the auth middleware.
      return raw;
    }
  }
  return null;
}

export function sessionCookie(token: string, secure: boolean): string {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** Seconds the caller must wait, or 0 when the attempt may proceed. */
export function tooManyAttempts(ip: string): number {
  const entry = attempts.get(ip);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    attempts.delete(ip);
    return 0;
  }
  if (entry.count < MAX_ATTEMPTS) return 0;
  return Math.ceil((entry.resetAt - Date.now()) / 1000);
}

export function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    attempts.set(ip, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

export function clearAttempts(ip: string): void {
  attempts.delete(ip);
}
