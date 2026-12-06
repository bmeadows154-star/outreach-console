# INV-0014 — $100 Opire hook bounty: submission pack

Target: <https://github.com/claude-builders-bounty/claude-builders-bounty/issues/3>
Reward: $100, paid by Opire on merge.
Files to ship (2): `hooks/block-destructive-bash/pre_tool_use.py`, `hooks/block-destructive-bash/README.md`

`pre_tool_use.py` and `README.md` in this folder are the exact files. They replace
the earlier console draft, which printed `{"status":"blocked"}` — a shape Claude Code
ignores, so it blocked nothing — checked `tool_name != "bash"` (the payload sends
`Bash`), read a non-existent `project_path` field, and never registered itself in
`settings.json`, so the hook would not have run at all.

---

## 1. Claim the bounty (do this first — Opire links the PR to the claim)

Open the issue and post this comment:

```
/opire try
```

That registers your attempt with Opire. Nothing else in this step.

## 2. Fork, branch, add the two files

With the GitHub CLI:

```sh
gh repo fork claude-builders-bounty/claude-builders-bounty --clone --remote
cd claude-builders-bounty
git checkout -b feat/pre-tool-use-destructive-guard
mkdir -p hooks/block-destructive-bash
cp /path/to/pre_tool_use.py /path/to/README.md hooks/block-destructive-bash/
git add hooks/block-destructive-bash
git commit -m "feat(hooks): pre-tool-use guard for destructive bash and SQL commands"
git push -u origin feat/pre-tool-use-destructive-guard
```

Web UI alternative: fork → **Add file → Create new file** → name it
`hooks/block-destructive-bash/pre_tool_use.py`, paste the script, commit to a new
branch, then repeat for the README in the same branch.

## 3. Open the PR

Title:

```
feat(hooks): pre-tool-use guard blocking destructive bash & SQL commands (#3)
```

Body (paste as-is, or save as `pr-body.md` and use `--body-file pr-body.md`):

```markdown
Closes #3.

Adds a `PreToolUse` hook that denies destructive Bash and SQL commands before they
run, logs every blocked attempt, and otherwise leaves Claude Code's permission flow
untouched.

## Files

- `hooks/block-destructive-bash/pre_tool_use.py` — the hook (Python 3.8+, stdlib only)
- `hooks/block-destructive-bash/README.md` — two-command install, verification, uninstall

## Acceptance criteria

| Requirement | How it is met |
| --- | --- |
| Follows Claude Code hooks format (`~/.claude/hooks/`) | Single script installed to `~/.claude/hooks/pre_tool_use.py`, registered under `hooks.PreToolUse` matcher `Bash` in `~/.claude/settings.json` |
| Blocks `rm -rf` | Any `rm` carrying both a recursive and a force flag: `-rf`, `-fr`, `-Rf`, `-r -f`, `--recursive --force`, including behind `sudo` and inside `find -exec` |
| Blocks `DROP TABLE` | Case-insensitive match anywhere in the command |
| Blocks `git push --force` | `git push` with `-f` or `--force`; `--force-with-lease` is deliberately allowed because it cannot drop others' commits |
| Blocks `TRUNCATE` | `TRUNCATE` and `TRUNCATE TABLE` |
| Blocks `DELETE FROM` without `WHERE` | Matched only when the statement contains no `WHERE` clause |
| Logs every blocked attempt | One line in `~/.claude/hooks/blocked.log`: UTC timestamp, rule, project path (`cwd` from the payload), full command with newlines escaped |
| Clear message to Claude | `permissionDecisionReason` explains the rule and the narrower alternative (scoped `WHERE`, `--force-with-lease`, backup instead of `rm -rf`) |
| Does not interfere with normal commands | Safe commands produce no output and exit 0, so existing allow/deny rules behave exactly as before |
| README install in ≤2 commands | `mkdir/cp/chmod`, then one idempotent Python snippet that merges the hook into `settings.json` |

## How it blocks

The hook answers with the current protocol rather than an opaque exit code:

```json
{"hookSpecificOutput": {"hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": "..."}}
```

It exits 0 on every path. Exit 2 is reserved by Claude Code for "this hook
failed", which reads differently to the model and to `/hooks` diagnostics than a
policy denial.

## Verified locally

`python3 pre_tool_use.py` fed real payloads on stdin — 11 destructive commands
denied with valid JSON, 8 safe commands silent, non-Bash tools and malformed stdin
silent, one log line written per denial:

```
rm -rf /                     deny   rm -r node_modules          allow
rm -fr build/                deny   git push --force-with-lease allow
sudo rm -rf /tmp/x           deny   git push origin main        allow
find . -exec rm -rf {} +     deny   DELETE FROM users WHERE id=1 allow
git push --force origin main deny   ls -la / npm test / pytest  allow
DROP TABLE users             deny
TRUNCATE TABLE audit_log     deny
DELETE FROM users            deny
```
```

## 4. After the PR

- Watch the PR for review comments; reply there, not on the issue.
- On merge, Opire releases the $100 to the Stripe payout account connected to your
  Opire profile. Connect that **before** the merge if it is not already connected,
  or the payout has nowhere to land.
- Keep the PR branch alive until it is merged or closed.

## Before you spend time on it — the honest odds

- The bounty repo has **5,362 pull requests and 0 merged** (checked 2026-12-04 via
  the GitHub search API: `is:pr is:merged` → `total_count: 0`). Nothing has ever
  been paid out there.
- Issue #3 has **1,904 comments** and no assignee — the `/opire try` comments are
  not being turned into assignments, which is what would happen if the Opire app
  were active on the repo. The `bounty` label is just a label.
- The reward is therefore nominal until the maintainer starts merging. The PR costs
  about 15 minutes and is harmless to leave open, but do not count the $100 as
  income, and do not spend anything chasing it.

If you want money this week, the same hook sells elsewhere: it is a complete,
tested deliverable you can list on Gumroad (you have an account connected) for a
few dollars, or offer as a paid 30-minute setup to a team already using Claude Code.
That path has a buyer who can actually pay you; this one depends on a maintainer
who has not merged anything in 250+ days.
