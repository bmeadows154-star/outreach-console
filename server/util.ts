export const nowIso = () => new Date().toISOString();

export const uid = (prefix = "id") =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export const clamp = (n: number, min = 0, max = 100) => Math.max(min, Math.min(max, n));

export const round = (n: number) => Math.round(n);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function stripHtml(input: string): string {
  return decodeEntities(
    input
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]{1,120})\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

export function decodeEntities(input: string): string {
  const map: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    mdash: "—",
    ndash: "–",
    hellip: "…",
    rsquo: "'",
    lsquo: "'",
    ldquo: '"',
    rdquo: '"',
  };
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => map[name.toLowerCase()] ?? m);
}

/** Pull the largest plausible money figure out of free text. */
export function parseMoney(text: string): number | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(/\u00a0/g, " ");
  const found: number[] = [];

  const withSymbol = /(?:US)?\$\s?([\d]{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k|m)?\b/gi;
  for (const m of cleaned.matchAll(withSymbol)) {
    const base = parseFloat(m[1].replace(/,/g, ""));
    if (!isFinite(base)) continue;
    const mult = m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1;
    found.push(base * mult);
  }

  const trailing = /\b([\d]{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(?:USD|usd|dollars?)\b/g;
  for (const m of cleaned.matchAll(trailing)) {
    const base = parseFloat(m[1].replace(/,/g, ""));
    if (isFinite(base)) found.push(base);
  }

  const plausible = found.filter((n) => n >= 5 && n <= 250_000);
  if (!plausible.length) return undefined;
  return Math.round(Math.max(...plausible));
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

export function tidy(text: string, max = 600): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function daysBetween(fromIso: string | undefined, to = Date.now()): number {
  if (!fromIso) return 0;
  const t = Date.parse(fromIso);
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((to - t) / 86_400_000));
}

export function money(n: number | undefined): string {
  if (n === undefined || n === null || !isFinite(n)) return "—";
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: n % 1 === 0 ? 0 : 2,
  });
}

export async function fetchJson<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 12_000, ...rest } = init;
  const res = await fetch(url, {
    ...rest,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: "application/json",
      "user-agent": "AutonomeConcourse/1.0 (opportunity scout; contact via site owner)",
      ...(rest.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${hostOf(url)}`);
  return (await res.json()) as T;
}
