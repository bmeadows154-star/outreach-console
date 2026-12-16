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
 * Exit 0 means both halves were observed. Exit 1 means they were not. Exit 2
 * means the check could not run at all — no browser, or a console with no
 * operator and no password. Every failure prints the reason, the next step and
 * the path of result.json.
 *
 * Everything it needs lives under .browser/ and .tab-check/ (both gitignored);
 * no /tmp fixture and no hardcoded browser path.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = (process.env.ORIGIN ?? `http://localhost:${process.env.PORT ?? "3000"}`).replace(/\/+$/, "");
const OUT_DIR = process.env.OUT_DIR ?? path.join(ROOT, ".tab-check");
// The SDK's default triggerMode is "space": it asks for a suggestion only after
// the draft ends in a space, so the text typed here has to end with one.
const TAIL = " I can start on Monday ";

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
// Without a font, Chromium inserts the first typed character and silently drops
// every one after it. scripts/browser-setup.sh unpacks one and writes this
// config; fontconfig reads FONTCONFIG_FILE before any of its own defaults.
const fontConf = path.join(ROOT, ".browser", "fonts.conf");
if (fs.existsSync(fontConf)) {
  process.env.FONTCONFIG_FILE ??= fontConf;
  process.env.FONTCONFIG_PATH ??= path.dirname(fontConf);
}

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
  if (result.hint) console.log(`next: ${result.hint}`);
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
      hint: "rerun as TAB_CHECK_PASSWORD='<at least 12 characters>' npm run check:tab (it creates the operator on first run, or logs in to the existing one)",
    });
  }
  if (password.length < 12) {
    stop(2, {
      stage: "sign-in",
      error: "TAB_CHECK_PASSWORD must be at least 12 characters",
      hint: "use a longer password in TAB_CHECK_PASSWORD and rerun",
    });
  }

  const url = session.initialized ? "/api/auth/login" : "/api/auth/setup";
  const { status, data } = await postJson(page, url, { password });
  if (status !== 200) {
    stop(2, {
      stage: "sign-in",
      error: `${url} answered ${status}: ${String(data.error ?? "unknown error")}`,
      hint: "if the operator already exists, TAB_CHECK_PASSWORD must be its password; otherwise delete data/auth.json to start first-run again",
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
      hint: "run npm install, then npm run browser:setup, then npm run check:tab",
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
      hint: "run npm run browser:setup (it installs the browser, its shared libraries and a font), then npm run check:tab",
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
        hint: "in the console, run the chain on an opportunity so it gets an outreach draft, then rerun npm run check:tab",
      });
    }

    await box.scrollIntoViewIfNeeded();
    await box.click();
    // A click lands the caret wherever it hits the text. Put it at the end of
    // the draft with the keyboard, the way a person would. With no font the
    // renderer cannot move the caret by key at all, so fall back to placing it
    // by script: the typing below still has to arrive key by key.
    await page.keyboard.press("Control+End");
    const before = await box.inputValue();
    const caretAtEnd = await box.evaluate((el) => {
      const area = el as HTMLTextAreaElement;
      if (area.selectionStart !== area.value.length || area.selectionEnd !== area.value.length) {
        area.setSelectionRange(area.value.length, area.value.length);
      }
      return area.selectionStart === area.value.length && area.selectionEnd === area.value.length;
    });
    if (!caretAtEnd) {
      stop(1, {
        stage: "type",
        error: "could not put the caret at the end of the draft",
        hint: "check that the editor is a visible textarea in a browser, then rerun npm run check:tab",
      });
    }

    // Type the trigger one key at a time, like a person does. The caret must
    // stay at the end of the draft: the SDK only asks for a suggestion when the
    // draft ends in a space and the caret is there (triggerMode "space").
    result.stage = "type";
    await box.pressSequentially(TAIL, { delay: 40 });
    const typed = await box.inputValue();
    if (typed !== `${before}${TAIL}`) {
      stop(1, {
        stage: "type",
        error: `typed text did not land: expected ${before.length + TAIL.length} characters, got ${typed.length}`,
        hint: "missing characters mean Chromium has no font: run npm run browser:setup, then npm run check:tab",
        before: before.length,
        typed: typed.length,
      });
    }

    result.stage = "suggestion";
    try {
      await page.waitForFunction(
        () => {
          const el = document.querySelector("[data-typeahead-suggestion]");
          return !!el && (el.textContent ?? "").trim().length > 0;
        },
        undefined,
        { timeout: 30_000 },
      );
    } catch {
      stop(1, {
        stage: "suggestion",
        error: "the editor showed no suggestion after the trigger was typed",
        hint: "check that .env holds AUTOCOMPLETE_API_KEY and AUTOCOMPLETE_WEBSITE_ORIGIN=http://localhost:3000, then restart the console and rerun npm run check:tab",
      });
    }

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

    if (!grew || !accepted) {
      stop(1, {
        stage: "tab",
        ghost,
        before: before.length,
        typed: typed.length,
        after: after.length,
        screenshots: shots,
        upstream: observed,
        error: `a suggestion was shown ("${ghost}") but one Tab appended nothing to the draft`,
        hint: "click into the draft textarea in a browser and press Tab by hand: if that works, rerun npm run check:tab; if it does not, the SDK's Tab handler or the console is at fault",
      });
    }

    write({
      stage: "done",
      ok: true,
      ghost,
      before: before.length,
      typed: typed.length,
      after: after.length,
      accepted,
      screenshots: shots,
      upstream: observed,
    });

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
