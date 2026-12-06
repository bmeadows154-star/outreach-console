import "./env.ts";
import { sleep, tidy } from "./util.ts";

const DEFAULT_BASES = ["https://freebuff.com/api/v1/paid/v1", "https://freebuff.com/api/v1/paid"];

let workingBase: string | null = null;
let lastFailureAt = 0;
const COOLDOWN_MS = 60_000;

export type EngineStatus = "unset" | "ok" | "unavailable";

export function modelName(): string {
  return process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
}

const PLACEHOLDER_KEY = /^(your[-_ ]?key.*|your[-_ ]?openai.*|replace[-_ ]?me.*|changeme.*|sk-(your|xxx+|placeholder).*|<.*>|\.{3,})$/i;

/** The key, or undefined when it is absent or still a placeholder. */
export function apiKey(): string | undefined {
  const raw = process.env.OPENAI_API_KEY?.trim();
  if (!raw) return undefined;
  if (PLACEHOLDER_KEY.test(raw) || raw.length < 12) return undefined;
  return raw;
}

export function hasKey(): boolean {
  return Boolean(apiKey());
}

export function keyState(): "missing" | "placeholder" | "set" {
  const raw = process.env.OPENAI_API_KEY?.trim();
  if (!raw) return "missing";
  return apiKey() ? "set" : "placeholder";
}

/** Clear the failure cooldown so a manual test hits the endpoint again. */
export function resetCooldown() {
  lastFailureAt = 0;
  workingBase = null;
}

export function status(): EngineStatus {
  if (!hasKey()) return "unset";
  if (workingBase) return "ok";
  if (lastFailureAt && Date.now() - lastFailureAt < COOLDOWN_MS) return "unavailable";
  return hasKey() ? "ok" : "unset";
}

export type ModelResult = { ok: true; text: string } | { ok: false; error: string };

function bases(): string[] {
  const envBase = process.env.OPENAI_BASE_URL?.trim();
  if (envBase) return [envBase];
  return workingBase ? [workingBase] : DEFAULT_BASES;
}

export async function callModel(
  system: string,
  user: string,
  maxTokens = 1400,
  timeoutMs = 60_000,
): Promise<ModelResult> {
  const key = apiKey();
  if (!key) {
    return {
      ok: false,
      error:
        keyState() === "placeholder"
          ? "OPENAI_API_KEY is still the placeholder value in .env"
          : "OPENAI_API_KEY is not set in .env",
    };
  }
  if (lastFailureAt && Date.now() - lastFailureAt < COOLDOWN_MS) {
    return { ok: false, error: "model endpoint cooling down after a recent failure" };
  }

  let lastError = "no endpoint attempted";
  for (const base of bases()) {
    const url = `${base.replace(/\/$/, "")}/chat/completions`;
    try {
      const res = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: modelName(),
          temperature: 0.35,
          max_tokens: maxTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (!res.ok) {
        lastError = `${res.status} from ${new URL(url).host}${new URL(url).pathname}`;
        if (res.status === 401 || res.status === 403) {
          lastFailureAt = Date.now();
          return { ok: false, error: `${lastError} (key rejected)` };
        }
        continue;
      }
      const data = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const text = data.choices?.[0]?.message?.content?.trim();
      if (!text) {
        lastError = "empty completion";
        continue;
      }
      workingBase = base;
      lastFailureAt = 0;
      return { ok: true, text };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (/abort|timeout/i.test(lastError)) {
        await sleep(150);
      }
    }
  }

  lastFailureAt = Date.now();
  return { ok: false, error: lastError };
}

export function extractJson(text: string): unknown | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      return null;
    }
  }
}

export async function callJson<T>(
  system: string,
  user: string,
  maxTokens = 1200,
  timeoutMs = 60_000,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const res = await callModel(system, user, maxTokens, timeoutMs);
  if (!res.ok) return res;
  const parsed = extractJson(res.text);
  if (!parsed) return { ok: false, error: `model returned non-JSON: ${tidy(res.text, 120)}` };
  return { ok: true, value: parsed as T };
}
