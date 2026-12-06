export type SourceId = "github" | "hn";

export type Status =
  | "discovered"
  | "qualified"
  | "rejected"
  | "planned"
  | "produced"
  | "reviewed"
  | "ready"
  | "approved"
  | "delivered"
  | "paid";

export type AgentRole = "analyst" | "planner" | "producer" | "reviewer" | "closer";

export interface LogLine {
  t: string;
  msg: string;
}

export interface AgentRun {
  id: string;
  role: AgentRole;
  status: "queued" | "running" | "done" | "failed";
  startedAt?: string;
  finishedAt?: string;
  logs: LogLine[];
  summary?: string;
  engine?: "model" | "heuristic" | "template";
}

export interface Analysis {
  automatable: number;
  value: number;
  effort: number;
  risk: number;
  composite: number;
  verdict: "pursue" | "watch" | "reject";
  rationale: string;
  estHours: number;
  estPayoutUsd: number;
  skills: string[];
  redFlags: string[];
  engine: "model" | "heuristic";
}

export interface Plan {
  objective: string;
  steps: string[];
  roster: { role: string; job: string }[];
  acceptance: string[];
}

export interface DeliverablePatch {
  repo: string;
  ref: string;
  /** real files that were read before the patch was written */
  read: string[];
  files: { path: string; change: string; added: number; removed: number; created: boolean }[];
  hunks: number;
  diff: string;
  /** problems found when the diff was checked against the real tree */
  problems: string[];
}

export interface Deliverable {
  title: string;
  body: string;
  engine: "model" | "template";
  patch?: DeliverablePatch;
  verification?: string[];
}

export interface Review {
  pass: boolean;
  score: number;
  issues: string[];
  engine: "model" | "heuristic";
  /** which files the reviewer confirmed against real source, when a patch exists */
  checked?: string[];
}

export interface Proposal {
  subject: string;
  body: string;
  priceUsd: number;
  terms: string[];
}

export type InvoiceStatus = "draft" | "sent" | "paid";

export interface Invoice {
  number: string;
  amountUsd: number;
  status: InvoiceStatus;
  issuedAt?: string;
  paidAt?: string;
  method?: string;
}

export interface RepoSignals {
  stars: number;
  createdAt: string;
  pushedAt: string;
  language: string | null;
  archived: boolean;
}

export interface Trust {
  score: number;
  notes: string[];
  /** Reasons this listing must never be auto-dispatched (mirror fixture, wallet bait). */
  blockers: string[];
}

export interface Opportunity {
  id: string;
  source: SourceId;
  url: string;
  title: string;
  org: string;
  repo?: RepoSignals;
  trust?: Trust;
  excerpt: string;
  postedAt?: string;
  payoutHintUsd?: number;
  tags: string[];
  discoveredAt: string;
  status: Status;
  running: boolean;
  analysis?: Analysis;
  plan?: Plan;
  deliverable?: Deliverable;
  review?: Review;
  proposal?: Proposal;
  invoice?: Invoice;
  runs: AgentRun[];
  notes?: string;
  rejectReason?: string;
}

export interface ActivityItem {
  id: string;
  at: string;
  kind: "scout" | "agent" | "human" | "money" | "error";
  text: string;
  oppId?: string;
}

export interface Settings {
  autopilot: boolean;
  minPayoutUsd: number;
  sources: Record<SourceId, boolean>;
  paymentHandle: string;
  modelStatus: "unset" | "ok" | "unavailable";
  keyState: "missing" | "placeholder" | "set";
  modelName: string;
  priceRateUsd: number;
}

export interface ScoutState {
  running: boolean;
  lastRunAt: string | null;
  summary: string | null;
  logs: LogLine[];
}

export interface AppState {
  opportunities: Opportunity[];
  activity: ActivityItem[];
  settings: Settings;
  scout: ScoutState;
  invoiceSeq: number;
  version: 1;
}
