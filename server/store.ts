import fs from "node:fs";
import path from "node:path";
import type { AppState, ActivityItem, Opportunity } from "../shared/types.ts";
import { nowIso, uid } from "./util.ts";
import { modelName, hasKey, keyState } from "./llm.ts";

const DATA_DIR = path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "state.json");

type Sub = { write: (chunk: string) => void; end: () => void };
const subscribers = new Set<Sub>();

function freshState(): AppState {
  return {
    opportunities: [],
    activity: [],
    settings: {
      autopilot: true,
      minPayoutUsd: 50,
      sources: { github: true, hn: true },
      paymentHandle: "",
      modelStatus: hasKey() ? "ok" : "unset",
      keyState: keyState(),
      modelName: modelName(),
      priceRateUsd: 65,
    },
    scout: { running: false, lastRunAt: null, summary: null, logs: [] },
    invoiceSeq: 0,
    version: 1,
  };
}

function load(): AppState {
  try {
    if (!fs.existsSync(DATA_FILE)) return freshState();
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) as AppState;
    if (!parsed || !Array.isArray(parsed.opportunities)) return freshState();
    const base = freshState();
    return {
      ...base,
      ...parsed,
      settings: {
        ...base.settings,
        ...parsed.settings,
        // only keep source flags that still exist in this build
        sources: {
          github: parsed.settings?.sources?.github !== false,
          hn: parsed.settings?.sources?.hn !== false,
        },
        modelName: modelName(),
        keyState: keyState(),
        // Boot is optimistic when a real key is present: the first failed call flips this.
        modelStatus: hasKey() ? "ok" : "unset",
      },
      scout: { ...base.scout, ...parsed.scout, running: false },
      opportunities: parsed.opportunities.map((o) => ({ ...o, running: false })),
    };
  } catch {
    return freshState();
  }
}

let state: AppState = load();
let saveTimer: NodeJS.Timeout | null = null;

export function getState(): AppState {
  return state;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
      console.error("persist failed", err);
    }
  }, 200);
}

export function subscribe(sub: Sub) {
  subscribers.add(sub);
}

export function unsubscribe(sub: Sub) {
  subscribers.delete(sub);
}

export function pingSubscribers() {
  for (const sub of subscribers) {
    try {
      sub.write(`: keep-alive\n\n`);
    } catch {
      subscribers.delete(sub);
    }
  }
}

export function broadcast() {
  const payload = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
  for (const sub of subscribers) {
    try {
      sub.write(payload);
    } catch {
      subscribers.delete(sub);
    }
  }
}

export function mutate(fn: (s: AppState) => void) {
  fn(state);
  scheduleSave();
  broadcast();
}

export function findOpp(id: string): Opportunity | undefined {
  return state.opportunities.find((o) => o.id === id);
}

export function logActivity(kind: ActivityItem["kind"], text: string, oppId?: string) {
  state.activity.unshift({ id: uid("act"), at: nowIso(), kind, text, oppId });
  if (state.activity.length > 250) state.activity.length = 250;
}

export function addOpportunity(opp: Opportunity) {
  state.opportunities.unshift(opp);
}

export function nextInvoiceNumber(): string {
  state.invoiceSeq += 1;
  return `INV-${String(state.invoiceSeq).padStart(4, "0")}`;
}
