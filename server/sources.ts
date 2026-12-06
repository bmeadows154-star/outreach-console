import type { RepoSignals, SourceId } from "../shared/types.ts";
import { cleanListingText } from "./clean.ts";
import { fetchJson, hostOf, parseMoney, stripHtml, tidy } from "./util.ts";

export interface RawItem {
  source: SourceId;
  url: string;
  title: string;
  org: string;
  excerpt: string;
  postedAt?: string;
  payoutHintUsd?: number;
  tags: string[];
  repo?: RepoSignals;
}

export interface ScoutReport {
  source: SourceId;
  found: number;
  error?: string;
}

export const SOURCE_META: Record<SourceId, { label: string; note: string }> = {
  github: { label: "GitHub bounties", note: "open issues labelled bounty / help-wanted with money in the body" },
  hn: { label: "Hacker News", note: "recent comments asking for paid freelance help, via the Algolia API" },
};

type GithubIssue = {
  html_url: string;
  title: string;
  body: string | null;
  created_at: string;
  repository_url: string;
  labels: { name: string }[];
  user?: { login: string };
};

function githubOrg(repositoryUrl: string): string {
  const m = /repos\/([^/]+)\/([^/]+)/.exec(repositoryUrl);
  return m ? `${m[1]}/${m[2]}` : hostOf(repositoryUrl);
}

const repoCache = new Map<string, { signals: RepoSignals; at: number }>();
const REPO_TTL_MS = 6 * 60 * 60 * 1000;

/** Repository age/size is the cheapest reliable signal against bait bounties. */
async function repoSignals(fullName: string, log: (m: string) => void): Promise<RepoSignals | undefined> {
  const cached = repoCache.get(fullName);
  if (cached && Date.now() - cached.at < REPO_TTL_MS) return cached.signals;
  try {
    const data = await fetchJson<{
      stargazers_count?: number;
      created_at?: string;
      pushed_at?: string;
      language?: string | null;
      archived?: boolean;
    }>(`https://api.github.com/repos/${fullName}`, { timeoutMs: 10_000 });
    const signals: RepoSignals = {
      stars: data.stargazers_count ?? 0,
      createdAt: data.created_at ?? "",
      pushedAt: data.pushed_at ?? "",
      language: data.language ?? null,
      archived: Boolean(data.archived),
    };
    repoCache.set(fullName, { signals, at: Date.now() });
    return signals;
  } catch (err) {
    log(`repo check failed for ${fullName}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

async function scoutGithub(log: (m: string) => void): Promise<RawItem[]> {
  const queries = [
    "label%3Abounty+state%3Aopen+type%3Aissue",
    "bounty+in%3Atitle+state%3Aopen+type%3Aissue",
    "label%3A%22help+wanted%22+money+state%3Aopen+type%3Aissue",
  ];
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const q of queries) {
    const url = `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=12`;
    log(`GET ${url.replace("https://api.github.com/search/issues?", "")}`);
    const data = await fetchJson<{ items?: GithubIssue[] }>(url, {
      headers: process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {},
    });
    const items = data.items ?? [];
    log(`↳ ${items.length} issues`);
    for (const issue of items) {
      if (seen.has(issue.html_url)) continue;
      seen.add(issue.html_url);
      // Template furniture is removed here so the analyst, planner and producer
      // never see contribution instructions instead of the actual requirement.
      const body = cleanListingText(issue.body ?? "");
      const haystack = `${issue.title} ${stripHtml(issue.body ?? "")}`;
      out.push({
        source: "github",
        url: issue.html_url,
        title: tidy(issue.title, 140),
        org: githubOrg(issue.repository_url),
        excerpt: tidy(body || "No description supplied.", 900),
        postedAt: issue.created_at,
        payoutHintUsd: parseMoney(haystack),
        tags: issue.labels.map((l) => l.name).slice(0, 6),
      });
    }
  }
  // Attach repository age/size so the analyst can reject bait repos. Unauthenticated
  // GitHub allows 60 core calls/hour, so the check is capped and cached; anything
  // that misses the cap stays unverified and is held rather than auto-dispatched.
  const uniqueRepos = [...new Set(out.map((item) => item.org))];
  const repos = uniqueRepos.slice(0, 15);
  if (uniqueRepos.length > repos.length) {
    log(`! ${uniqueRepos.length - repos.length} repo(s) skipped by the verification cap — those listings stay unverified`);
  }
  let verified = 0;
  for (const full of repos) {
    const signals = await repoSignals(full, log);
    if (!signals) continue;
    verified += 1;
    for (const item of out) if (item.org === full) item.repo = signals;
  }
  log(`↳ verified ${verified}/${uniqueRepos.length} repositories`);

  return out;
}

type HnHit = {
  objectID: string;
  comment_text?: string;
  story_id?: number;
  story_title?: string;
  author?: string;
  created_at?: string;
};

async function scoutHackerNews(log: (m: string) => void): Promise<RawItem[]> {
  const queries = ['"looking for a freelancer"', '"paid gig"', '"bounty" "USD"'];
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const q of queries) {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
      q.replace(/"/g, ""),
    )}&tags=comment&hitsPerPage=8`;
    log(`algolia search: ${q}`);
    const data = await fetchJson<{ hits?: HnHit[] }>(url);
    const hits = data.hits ?? [];
    log(`↳ ${hits.length} comments`);
    for (const hit of hits) {
      const text = stripHtml(hit.comment_text ?? "");
      if (text.length < 140) continue;
      // skip the recurring meta threads and anything older than a quarter — a stale
      // request is not a live opportunity.
      if (/freelancer\? seeking freelancer|who is hiring|who wants to be hired/i.test(hit.story_title ?? "")) continue;
      if (!hit.created_at || Date.now() - Date.parse(hit.created_at) > 95 * 86_400_000) continue;
      if (!/(pay|paid|budget|\$|rate|bounty|hire|commission)/i.test(text)) continue;
      const id = hit.objectID;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        source: "hn",
        url: `https://news.ycombinator.com/item?id=${id}`,
        title: tidy(hit.story_title ? `HN · ${hit.story_title}` : "HN freelance request", 140),
        org: hit.author ? `@${hit.author}` : "Hacker News",
        excerpt: tidy(text, 520),
        postedAt: hit.created_at,
        payoutHintUsd: parseMoney(text),
        tags: ["hacker-news", "freelance"],
      });
    }
  }
  return out;
}


export async function scoutAll(
  enabled: SourceId[],
  log: (msg: string) => void,
): Promise<{ items: RawItem[]; reports: ScoutReport[] }> {
  const items: RawItem[] = [];
  const reports: ScoutReport[] = [];

  for (const source of enabled) {
    if (!SOURCE_META[source]) continue;
    log(`— ${SOURCE_META[source].label} —`);
    try {
      const found = source === "github" ? await scoutGithub(log) : await scoutHackerNews(log);
      items.push(...found);
      reports.push({ source, found: found.length });
      log(`✓ ${SOURCE_META[source].label}: ${found.length} candidates`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      reports.push({ source, found: 0, error });
      log(`✕ ${SOURCE_META[source].label} failed: ${error}`);
    }
  }

  return { items, reports };
}
