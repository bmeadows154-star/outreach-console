# Block destructive commands — Claude Code `PreToolUse` hook

A single-file Python hook that stops `rm -rf`, `DROP TABLE`, `git push --force`,
`TRUNCATE` and `DELETE FROM` without a `WHERE` before Claude Code runs them,
logs every blocked attempt, and otherwise stays out of the way.

Requires Python 3.8+ (standard library only) and Claude Code with hooks support.

## Install (2 commands)

```sh
mkdir -p ~/.claude/hooks && cp pre_tool_use.py ~/.claude/hooks/ && chmod +x ~/.claude/hooks/pre_tool_use.py
```

```sh
python3 - <<'PY'
import json, pathlib
p = pathlib.Path.home() / ".claude" / "settings.json"
p.parent.mkdir(parents=True, exist_ok=True)
cfg = json.loads(p.read_text()) if p.exists() and p.read_text().strip() else {}
groups = cfg.setdefault("hooks", {}).setdefault("PreToolUse", [])
already = any("pre_tool_use.py" in h.get("command", "") for g in groups for h in g.get("hooks", []))
if not already:
    groups.append({"matcher": "Bash", "hooks": [{"type": "command", "command": "~/.claude/hooks/pre_tool_use.py"}]})
    p.write_text(json.dumps(cfg, indent=2) + "\n")
    print("registered PreToolUse hook in", p)
else:
    print("PreToolUse hook already registered in", p)
PY
```

Restart Claude Code (or run `/hooks` once) and the hook is live. The second
command is idempotent: re-running it does not add a duplicate entry.

## Verify

Ask Claude to run `rm -rf /tmp/hook-demo`. The call is denied with an
explanation and a line appears in the log:

```sh
tail -n 3 ~/.claude/hooks/blocked.log
# 2026-12-04T10:22:41Z | reason=recursive forced delete (rm -rf) | path=/Users/you/project | command=rm -rf /tmp/hook-demo
```

Then run `ls` — it executes normally with no log entry and no prompt.

## Blocked patterns

| Pattern | Matching rule |
| --- | --- |
| `rm -rf` | `rm` with a recursive **and** a force flag — `-rf`, `-fr`, `-Rf`, `-r -f`, `--recursive --force`, also inside `sudo` and `find -exec` |
| `git push --force` | `git push` with `-f` or `--force`; `--force-with-lease` is allowed because it refuses to drop others' commits |
| `DROP TABLE` | case-insensitive, anywhere in the command |
| `TRUNCATE` | `TRUNCATE` / `TRUNCATE TABLE` |
| `DELETE FROM` | only when the statement has no `WHERE` clause |

## Behaviour

- **Block:** prints `hookSpecificOutput.permissionDecision = "deny"` with a
  reason, so Claude sees the explanation and can adjust. The process still
  exits 0 — exit 2 would report a hook failure instead of a policy denial.
- **Allow:** prints nothing, exits 0, so your existing permission rules and
  auto-approve settings decide as usual.
- **Log:** one line per blocked attempt in `~/.claude/hooks/blocked.log` —
  UTC timestamp, rule, project path (`cwd` from the hook payload) and the full
  command, with newlines escaped so each attempt stays on one line.
- **Fail-open:** malformed stdin, a non-Bash tool, or an unwritable log file
  never blocks a safe command.

## Uninstall

```sh
python3 -c "import json,pathlib;p=pathlib.Path.home()/'.claude/settings.json';c=json.loads(p.read_text());c['hooks']['PreToolUse']=[g for g in c['hooks']['PreToolUse'] if not any('pre_tool_use.py' in h.get('command','') for h in g.get('hooks',[]))];p.write_text(json.dumps(c,indent=2)+'\n')" && rm -f ~/.claude/hooks/pre_tool_use.py
```
