#!/usr/bin/env python3
"""Claude Code PreToolUse hook: approve destructive Bash and SQL commands.

Reads the hook payload from stdin, records every blocked attempt in
~/.claude/hooks/blocked.log, and answers with the current Claude Code
permission protocol:

    {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                            "permissionDecision": "deny",
                            "permissionDecisionReason": "..."}}

Safe commands print nothing and exit 0, so Claude Code's normal permission
flow (including any allow rules the user configured) is untouched.
Python 3.8+, standard library only.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone

LOG_PATH = os.path.expanduser("~/.claude/hooks/blocked.log")

# Words that can precede the real program in a segment (sudo rm -rf ...).
WRAPPERS = {"sudo", "doas", "command", "env", "nohup", "time", "exec"}
SEGMENT_SPLIT = re.compile(r"\|\||&&|[;|\n]")

# rm carrying both a recursive and a force flag, in any order or spelling.
RM_RECURSIVE_FORCE = re.compile(
    r"\brm\s+(?:-[^\s]*[rR][^\s]*[fF]|-[^\s]*[fF][^\s]*[rR])"
)
# --force-with-lease is deliberately not matched: it refuses to lose commits.
GIT_FORCE_PUSH = re.compile(r"\bgit\s+push\b[^\n|;&]*\s(?:-f|--force)(?![\w-])")
DROP_TABLE = re.compile(r"\bdrop\s+table\b", re.IGNORECASE)
TRUNCATE = re.compile(r"\btruncate\s+(?:table\s+)?[\w\"`\[\.]", re.IGNORECASE)
DELETE_WITHOUT_WHERE = re.compile(
    r"\bdelete\s+from\b(?![\s\S]*?\bwhere\b)", re.IGNORECASE
)

REASONS = {
    "rm": "recursive forced delete (rm -rf)",
    "push": "forced git push (git push --force)",
    "drop": "DROP TABLE",
    "truncate": "TRUNCATE",
    "delete": "DELETE FROM with no WHERE clause",
}

MESSAGE = (
    "[pre-tool-use hook] Blocked: {reason}.\n"
    "Command: {command}\n"
    "This is destructive and cannot be undone, so it was not run. Narrow it "
    "instead: add a WHERE clause to the DELETE, use 'git push "
    "--force-with-lease', or move files to a backup rather than rm -rf. If the "
    "command was safe (for example the pattern only appears inside a commit "
    "message), rewrite it so the destructive text is not in the shell command."
)


def segments(command):
    """Yield argv-style token lists, one per shell segment."""
    for raw in SEGMENT_SPLIT.split(command):
        tokens = raw.split()
        while tokens and tokens[0] in WRAPPERS:
            tokens.pop(0)
        if tokens:
            yield tokens


def rm_is_recursive_force(tokens):
    program = tokens[0].rsplit("/", 1)[-1]
    if program != "rm":
        return False
    args = tokens[1:]
    short = "".join(a[1:] for a in args if a.startswith("-") and not a.startswith("--"))
    long_flags = {a for a in args if a.startswith("--")}
    recursive = "r" in short.lower() or "--recursive" in long_flags
    force = "f" in short.lower() or "--force" in long_flags
    return recursive and force


def find_violation(command):
    """Return a reason key for the first rule the command breaks, else None."""
    # Regex check also catches rm -rf nested inside another command
    # (find ... -exec rm -rf {} +) that argv scanning would miss.
    if RM_RECURSIVE_FORCE.search(command) or any(
        rm_is_recursive_force(tokens) for tokens in segments(command)
    ):
        return "rm"
    if GIT_FORCE_PUSH.search(command):
        return "push"
    if DROP_TABLE.search(command):
        return "drop"
    if TRUNCATE.search(command):
        return "truncate"
    if DELETE_WITHOUT_WHERE.search(command):
        return "delete"
    return None


def log_block(reason, command, project_path):
    """Append one line per blocked attempt. Never let logging break the hook."""
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        flat = command.replace("\r", " ").replace("\n", "\\n")
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(
                "{stamp} | reason={reason} | path={path} | command={cmd}\n".format(
                    stamp=stamp, reason=reason, path=project_path, cmd=flat
                )
            )
    except OSError:
        pass


def main():
    try:
        payload = json.load(sys.stdin)
    except (ValueError, UnicodeDecodeError):
        return 0  # Unreadable payload: stay out of the way.
    if not isinstance(payload, dict):
        return 0

    if str(payload.get("tool_name") or "").lower() != "bash":
        return 0

    tool_input = payload.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(command, str) or not command.strip():
        return 0

    reason = find_violation(command)
    if reason is None:
        return 0

    project_path = payload.get("cwd") or os.getcwd()
    message = MESSAGE.format(reason=REASONS[reason], command=command.strip())
    log_block(REASONS[reason], command.strip(), project_path)

    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": message,
                },
                "systemMessage": message,
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
