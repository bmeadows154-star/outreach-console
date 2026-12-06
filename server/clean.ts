import { decodeEntities } from "./util.ts";

/**
 * GitHub issue bodies mix two things: instructions to the reporter (preamble,
 * QA fields, checklists) and the actual task. This module removes the former.
 *
 * The critical safety rule is WORK_VERB: if a line asks for something to be
 * written, updated, created and so on, it is never dropped — so a bounty whose
 * deliverable *is* the contributing guide keeps its task, while "read our
 * contributing guidelines before filing" is still removed.
 */

/** Lines that are metadata regardless of wording. */
const DROP_ALWAYS: RegExp[] = [
  /^[_\-\*\s]{3,}$/,
  /^<!--.*-->$/,
  /if this was caught during/i,
  /regression testing,? add the test/i,
  /\bbrowserstack\b/i,
  /^>\s*\*\*.*(notice|mirror)/i,
  /^>\s*(please|note)\b/i,
];

/** Imperative preamble aimed at the reporter — dropped unless it states work. */
const DROP_PREAMBLE: RegExp[] = [
  /^if you (haven.?t|have not) already\b/i,
  /^check out (our|the) (contributing|contribution)\b/i,
  /^(please )?(read|see) (our|the) (contributing|contribution) (guidelines?|guide|docs?)\b/i,
  /^to join (our|the) slack\b/i,
  /^(please )?fill out (this|the) form\b/i,
  /^before (you )?(submit|submitting|file|filing|open|opening)\b/i,
  /^(please )?search (for )?(existing|open) (issues|prs|pull requests)\b/i,
  /^avoid (creating )?duplicat/i,
  /^do not (file|report) (a )?security (issue|vulnerabilit)/i,
  /^thank(s| you) for (taking the time|reporting|your interest)/i,
  /^please (provide|include) (as much|the following)/i,
  /^when (reporting|filing|opening)/i,
  /^(please )?make sure (you )?(have )?(read|checked)\b/i,
];

/** A line containing one of these is describing deliverable work. */
const WORK_VERB =
  /\b(add|write|rewrite|update|create|draft|implement|fix|remove|delete|migrate|refactor|document|improve|expand|translate|build|publish|revise|replace|introduce|convert|produce|prepare|submit a (pr|patch|pull request))\b/i;

const DROP_CHECKBOX =
  /^[-*+]\s*\[[ xX]\]\s*(i|we)\b.*\b(read|search|check|confirm|agree|understand|verif|review|ensured?)\b/i;

/** Template fields that carry metadata rather than the task itself. */
const META_FIELD =
  /^(?:[-*+]\s*)?\**\s*(?:version(?: number)?|app version|build number|reproducible in [a-z]+|platform|browser|desktop os|mobile os|device(?: used)?|environment|logs?|stack ?trace|screenshots?|photos|videos?|notes(?:\/photos\/videos)?|email(?: or phone)?(?: of affected tester)?(?: \(no customers\))?|slack (?:conversation|thread)|issue reported by|reported by|bug source|app component|priority|frequency|affected (?:users?|area)|allocation|reward|deadline|settlement rail|escrow[^:]{0,40}|payout[^:]{0,40}|wallet(?: address)?|tx(?: hash)?|live board)\s*\??\s*\**\s*:/i;

const BOLD_LABEL = /^\*\*([^*]{2,70})\*\*\s*:?\s*(.*)$/;

function stripFurniture(raw: string): string {
  let text = raw.replace(/<!--[\s\S]*?-->/g, "");
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const kept: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) {
      kept.push("");
      continue;
    }

    if (DROP_ALWAYS.some((re) => re.test(line))) continue;

    // Safety valve: a line that asks for work is kept even if it also looks like
    // template furniture (e.g. "Update the contributing guide to cover X").
    const statesWork = WORK_VERB.test(line);
    if (!statesWork) {
      if (DROP_PREAMBLE.some((re) => re.test(line))) continue;
      if (DROP_CHECKBOX.test(line)) continue;
      if (META_FIELD.test(line) && line.length < 200) continue;
    }

    // Keep requirement content, drop the markdown bold. A bare label with no
    // value is a heading, so it goes; a label with a value becomes plain text.
    const bold = BOLD_LABEL.exec(line);
    if (bold) {
      const label = bold[1].replace(/[?:]+$/, "").trim();
      const value = bold[2].trim();
      if (!value) continue;
      kept.push(`${label}: ${value}`);
      continue;
    }

    // a line that is only a bare url or an "@user" mention carries no requirement
    if (/^(https?:\/\/\S+|@[\w-]+)$/.test(line)) continue;
    kept.push(line);
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s*([_\-]{3,}|:|\u2022)\s*/gm, "")
    .trim();
}

function stripSentences(text: string): string {
  return text
    .split("\n")
    .map((paragraph) => {
      if (!paragraph.trim()) return "";
      return paragraph
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => {
          const s = sentence.trim();
          if (!s) return false;
          if (WORK_VERB.test(s)) return true;
          return !DROP_PREAMBLE.some((re) => re.test(s));
        })
        .join(" ");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function cleanListingText(raw: string): string {
  const withoutHtml = decodeEntities(raw).replace(/\[([^\]]{1,140})\]\([^)]*\)/g, "$1");
  const furnitureRemoved = stripFurniture(withoutHtml);
  const sentencesRemoved = stripSentences(furnitureRemoved)
    .replace(/\*\*/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n\s*([.,;:])/g, "$1")
    .trim();

  // If the filters were too aggressive, fall back to the furniture pass rather
  // than handing the agents an empty listing.
  if (sentencesRemoved.replace(/[^a-z0-9]/gi, "").length < 40) {
    return furnitureRemoved.replace(/[^a-z0-9]/gi, "").length < 40 ? "" : furnitureRemoved;
  }
  return sentencesRemoved;
}
