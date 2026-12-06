import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";

/**
 * Prove the Outreach draft editor end to end: the Autocomplete SDK asks our
 * broker for a browser token, a real suggestion comes back over the network, and
 * one Tab appends a word of it to the draft.
 *
 *   npm run check:tab
 *   ORIGIN=http://localhost:3000 TAB_CHECK_PASSWORD=… npm run check:tab
 *
 * Exit 0 means both halves were observed. Exit 1 means they were not (the reason
 * and the last stage reachable are in result.json). Exit 2 means the check could
 * not run at all — no browser, or a console with no operator and no password.
 *
 * Everything it needs lives under .browser/ and .tab-check/ (both gitignored);
 * no /tmp fixture and no hardcoded browser path.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = (process.env.ORIGIN ?? `http://localhost:${process.env.PORT ?? "3000"}`).replace(/\/+$/, "");
const OUT_DIR = process.env.OUT_DIR ?? path.join(ROOT, ".tab-check");
// The SDK's default triggerMode is "space": it asks for a suggestion only after
// the draft ends in a space, so the text appended here has to end with one.
const TAIL = process.env.TAB_CHECK_TAIL ?? " I can start on Monday ";

// Point Playwright and the dynamic loader at the provisioned browser (see
// scripts/browser-setup.sh) before anything loads it. Env set here is inherited
// by the browser process Playwright spawns.
const browsersDir = path.join(ROOT, ".browser", "browsers");
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(browsersDir)) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
}
const libDirs = [
  path.join(ROOT, ".browser", "libs", "usr", "lib", "x86_64-linux-gnu"),
  path.join(ROOT, ".browser", "libs", "usr", "lib"),
].filter((dir) => fs.existsSync(dir));
if (libDirs.length) {
  process.env.LD_LIBRARY_PATH = [...libDirs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
}
const fontDir = path.join(ROOT, ".browser", "libs", "etc", "fonts");
if (fs.existsSync(fontDir) && !process.env.FONTCONFIG_PATH) process.env.FONTCONFIG_PATH = fontDir;

type Result = {
  at: string;
  origin: string;
  ok: boolean;
  stage: string;
  ghost?: string;
  before?: number;
  typed?: number;
  after?: number;
  accepted?: string;
  screenshots?: string[];
  upstream?: { call: string; status: number }[];
  error?: string;
  hint?: string;
};

const result: Result = { at: new Date().toISOString(), origin: ORIGIN, ok: false, stage: "start" };

function write(extra: Partial<Result>): void {
  Object.assign(result, extra);
  result.at = result.at || new Date().toISOString();
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  } catch {
    /* the exit code still says what happened */
  }
}

function stop(code: number, extra: Partial<Result>): never {
  write(extra);
  console.log(`${code === 0 ? "PASS" : code === 2 ? "SKIP" : "FAIL"}  ${result.stage}: ${result.error ?? result.ghost ?? ""}`);
  console.log(`result: ${path.join(OUT_DIR, "result.json")}`);
  process.exit(code);
}

async function readSession(page: Page) {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store", credentials: "same-origin" });
    return (await res.json()) as { authenticated: boolean; initialized: boolean };
  });
}

async function postJson(page: Page, url: string, body: unknown) {
  return page.evaluate(
    async ({ url, body }: { url: string; body: unknown }) => {
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    },
    { url, body },
  );
}

async function signIn(page: Page): Promise<void> {
  const password = process.env.TAB_CHECK_PASSWORD ?? "";
  const session = await readSession(page);
  if (session.authenticated) return;

  if (!password) {
    stop(2, {
      stage: "sign-in",
      error: "the console has no operator session and TAB_CHECK_PASSWORD is not set",
      hint: "sign in once in a browser, or rerun with TAB_CHECK_PASSWORD=<12+ characters> to create/use an operator",
    });
  }
  if (password.length < 12) {
    stop(2, { stage: "sign-in", error: "TAB_CHECK_PASSWORD must be at least 12 characters" });
  }

  const url = session.initialized ? "/api/auth/login" : "/api/auth/setup";
  const { status, data } = await postJson(page, url, { password });
  if (status !== 200) {
    stop(2, {
      stage: "sign-in",
      error: `${url} answered ${status}: ${String(data.error ?? "unknown error")}`,
      hint: "if the operator already exists, TAB_CHECK_PASSWORD must be its password",
    });
  }
}

async function main(): Promise<void> {
  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    stop(2, {
      stage: "browser",
      error: "playwright is not installed",
      hint: "npm install, then npm run browser:setup",
    });
  }

  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROME_PATH || undefined,
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });
  } catch (err) {
    stop(2, {
      stage: "browser",
      error: err instanceof Error ? err.message.split("\n")[0] : "chromium failed to start",
      hint: "run npm run browser:setup (it also provisions the shared libraries)",
    });
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);

  const observed: { call: string; status: number }[] = [];
  page.on("response", (res) => {
    try {
      const url = res.url();
      if (url.includes("autocomplete.dev")) observed.push({ call: new URL(url).pathname, status: res.status() });
    } catch {
      /* ignore unparsable urls */
    }
  });

  try {
    result.stage = "load";
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });

    result.stage = "sign-in";
    await signIn(page);
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 60_000 });

    result.stage = "editor";
    // The first load after a restart can race Vite's dependency re-optimisation
    // (it answers 504 for the stale dep hash until the page is fetched again), so
    // one reload is allowed before this is treated as a failure.
    try {
      await page.waitForSelector(".detail, .empty", { timeout: 25_000 });
    } catch {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForSelector(".detail, .empty", { timeout: 25_000 });
    }

    // The rail lists every opportunity newest-first; the editor only exists for
    // one that already has an outreach draft, so walk the list until it appears.
    const box = page.locator("textarea.proposal-edit");
    if ((await box.count()) === 0) {
      const rows = page.locator(".opp");
      const total = await rows.count();
      for (let i = 0; i < total; i++) {
        await rows.nth(i).click();
        if ((await box.count()) > 0) break;
      }
    }
    if ((await box.count()) === 0) {
      stop(1, {
        stage: "editor",
        error: "no opportunity on this console has an outreach draft to type into",
        hint: "run the scout and the agent chain so a draft exists, then rerun",
      });
    }

    await box.scrollIntoViewIfNeeded();
    await box.click();
    const before = await box.inputValue();

    // Per-character typing is unreliable in a headless container (key presses
    // can arrive out of order and the caret ends up mid-draft), so the trigger
    // goes in through the editing pipeline in one step: set the value, put the
    // caret at the end, fire the input event. The textarea's own onChange runs,
    // exactly as it does for a paste.
    result.stage = "type";
    await box.evaluate((el, tail) => {
      const area = el as HTMLTextAreaElement;
      const next = `${area.value}${tail}`;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      area.focus();
      setter?.call(area, next);
      area.setSelectionRange(next.length, next.length);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }, TAIL);
    await page.waitForFunction(
      (expected) => {
        const el = document.querySelector("textarea.proposal-edit") as HTMLTextAreaElement | null;
        return !!el && el.value.length === expected && el.selectionStart === el.value.length;
      },
      before.length + TAIL.length,
      { timeout: 5_000 },
    );
    const typed = await box.inputValue();

    result.stage = "suggestion";
    await page.waitForFunction(
      () => {
        const el = document.querySelector("[data-typeahead-suggestion]");
        return !!el && (el.textContent ?? "").trim().length > 0;
      },
      undefined,
      { timeout: 30_000 },
    );

    const ghost = ((await page.locator("[data-typeahead-suggestion]").first().textContent()) ?? "").trim();
    const mid = await box.inputValue();
    const shots: string[] = [];
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const ghostShot = path.join(OUT_DIR, "suggestion.png");
    await page.screenshot({ path: ghostShot });
    shots.push(ghostShot);

    result.stage = "tab";
    await page.keyboard.press("Tab");
    await page
      .waitForFunction(
        (prev) => {
          const el = document.querySelector("textarea.proposal-edit") as HTMLTextAreaElement | null;
          return !!el && el.value !== prev;
        },
        mid,
        { timeout: 5_000 },
      )
      .catch(() => undefined);

    const after = await box.inputValue();
    const acceptedShot = path.join(OUT_DIR, "accepted.png");
    await page.screenshot({ path: acceptedShot });
    shots.push(acceptedShot);

    const accepted = after.length > mid.length ? after.slice(mid.length) : "";
    const grew = after.length > mid.length && after.startsWith(mid);

    write({
      stage: grew ? "done" : "tab",
      ok: grew && accepted.length > 0,
      ghost,
      before: before.length,
      typed: typed.length,
      after: after.length,
      accepted,
      screenshots: shots,
      upstream: observed,
      ...(grew ? {} : { error: "Tab did not append anything to the draft" }),
    });

    if (!result.ok) {
      console.log(`FAIL  ghost "${ghost}" but Tab did not append to the draft`);
      console.log(`result: ${path.join(OUT_DIR, "result.json")}`);
      process.exitCode = 1;
      return;
    }

    console.log(`PASS  suggestion "${ghost}"`);
    console.log(`PASS  one Tab appended ${JSON.stringify(accepted)} (${mid.length} → ${after.length} chars)`);
    console.log(`screenshots: ${shots.join(", ")}`);
    console.log(`result: ${path.join(OUT_DIR, "result.json")}`);
  } catch (err) {
    stop(1, { stage: result.stage, error: err instanceof Error ? err.message.split("\n")[0] : "check failed" });
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

void main();
