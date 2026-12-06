import type { AppState } from "../shared/types.ts";

export interface Metrics {
  discovered: number;
  qualified: number;
  awaiting: number;
  awaitingValue: number;
  pipeline: number;
  approvedValue: number;
  collected: number;
  paidCount: number;
  running: number;
  rejected: number;
}

export function metricsOf(state: AppState): Metrics {
  const opps = state.opportunities;
  const paid = opps.filter((o) => o.status === "paid" && o.invoice?.status === "paid");
  const collected = paid.reduce((sum, o) => sum + (o.invoice?.amountUsd ?? 0), 0);
  const awaitingList = opps.filter((o) => o.status === "ready");
  const inPipeline = opps.filter((o) =>
    ["qualified", "planned", "produced", "reviewed", "ready", "approved", "delivered"].includes(o.status),
  );
  return {
    discovered: opps.length,
    qualified: opps.filter((o) => o.analysis && o.analysis.verdict !== "reject").length,
    awaiting: awaitingList.length,
    awaitingValue: awaitingList.reduce((sum, o) => sum + (o.proposal?.priceUsd ?? o.analysis?.estPayoutUsd ?? 0), 0),
    pipeline: inPipeline.reduce(
      (sum, o) => sum + (o.proposal?.priceUsd ?? o.analysis?.estPayoutUsd ?? 0),
      0,
    ),
    approvedValue: opps
      .filter((o) => ["approved", "delivered"].includes(o.status))
      .reduce((sum, o) => sum + (o.invoice?.amountUsd ?? 0), 0),
    collected,
    paidCount: paid.length,
    running: opps.filter((o) => o.running).length,
    rejected: opps.filter((o) => o.status === "rejected").length,
  };
}

export const STATUS_LABEL: Record<string, string> = {
  discovered: "discovered",
  qualified: "qualified",
  rejected: "rejected",
  planned: "planned",
  produced: "produced",
  reviewed: "reviewed",
  ready: "awaiting you",
  approved: "invoiced",
  delivered: "delivered",
  paid: "paid",
};
