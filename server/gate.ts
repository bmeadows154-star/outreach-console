/**
 * The review gate.
 *
 * The reviewer prompt asks the model to keep a flagged diff under 70 and to pass
 * only when it can name the lines it verified. A model that ignores that is not
 * allowed to turn rejected work into an invoice, so the verdict is enforced here
 * rather than taken from the model's `pass` field.
 */
import type { Review } from "../shared/types.ts";

/** A review has to clear this to let the closer price the work. */
export const PASS_SCORE = 70;

/** A diff with no file, or no hunk, is not a patch — nothing should store one. */
export function patchIsUsable(
  patch: { files: unknown[]; hunks: number } | null | undefined,
): boolean {
  return Boolean(patch && patch.files.length > 0 && patch.hunks > 0);
}

export interface GateScope {
  /** The deliverable carries a patch, so a verdict about the prose proves nothing about it. */
  patch?: boolean;
  /** The review actually ran on the diff, with the files it changes in front of it. */
  patchReviewed?: boolean;
  /** The template engine wrote the draft: headings filled from the listing, no client work. */
  templateDrafted?: boolean;
}

export interface GateOptions {
  log?: (msg: string) => void;
  scope?: GateScope;
}

/**
 * Applies the deterministic rules to a review: an automatic flag means the work
 * cannot pass and caps the score below the pass line, and a score under the pass
 * line is a rejection even when the model said "pass". Flags are merged into the
 * issues so a rework pass is told exactly what broke.
 */
export function enforceGate(review: Review, problems: string[], options: GateOptions = {}): Review {
  const log = options.log ?? (() => {});
  const flags = [...problems];

  // A patch is only reviewable against the code it changes. The heuristic and
  // template checkers score prose and never see a diff, so their "pass" would be
  // a verdict on something they did not look at — never enough to invoice a patch.
  if (options.scope?.patch && !(review.engine === "model" && options.scope.patchReviewed)) {
    flags.push(
      review.engine === "model"
        ? "the model reviewed the prose, not the diff — a patch needs a review of its own changes against source at HEAD"
        : `a ${review.engine} check scored the prose, not the diff — a patch can only pass a model review of its changes`,
    );
  }

  // A scaffold is not work. The template engine fills the section headings from the
  // listing, so a structural pass on it says the shape is complete, not that anything
  // was written for the client — never enough to invoice.
  if (options.scope?.templateDrafted) {
    flags.push(
      "the template engine wrote this scaffold — set OPENAI_API_KEY so there is real work to review",
    );
  }

  const issues = [...new Set([...flags, ...review.issues].map((s) => s.trim()).filter(Boolean))].slice(
    0,
    8,
  );
  const score = flags.length ? Math.min(review.score, PASS_SCORE - 1) : review.score;
  const pass = review.pass && score >= PASS_SCORE;

  if (review.pass && flags.length) log(`Gate: ${flags.length} automatic flag(s) — this review cannot pass`);
  if (review.pass && score < PASS_SCORE) {
    log(`Gate: ${score}/100 is under the ${PASS_SCORE} pass line — recorded as a rejection`);
  }
  return { ...review, pass, score, issues };
}
