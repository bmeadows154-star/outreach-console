#!/usr/bin/env python3
"""Offline check: feeds real PreToolUse payloads to pre_tool_use.py.

Run from this folder:  python3 test_hook.py
Every destructive command must come back as permissionDecision "deny";
every safe command must print nothing.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "pre_tool_use.py")

BLOCK = [
    "rm -rf /", "rm -fr build/", "rm -r -f dist", "sudo rm -rf /tmp/x",
    "find . -name '*.pyc' -exec rm -rf {} +", "git push --force origin main",
    "git push -f", "psql -c 'DROP TABLE users'", "TRUNCATE TABLE audit_log;",
    'mysql -e "DELETE FROM users"', "cd repo && rm -Rf .git",
]
ALLOW = [
    "ls -la", "npm test", "rm build/old.txt", "rm -r node_modules",
    "git push --force-with-lease origin main", "git push origin main",
    "psql -c 'DELETE FROM users WHERE id = 1'", "python3 -m pytest -q",
]


def run(command):
    payload = json.dumps({
        "session_id": "test", "cwd": os.getcwd(), "hook_event_name": "PreToolUse",
        "tool_name": "Bash", "tool_input": {"command": command},
    })
    done = subprocess.run([sys.executable, HOOK], input=payload,
                          capture_output=True, text=True)
    return done.returncode, done.stdout.strip()


def main():
    failures = 0
    for command in BLOCK:
        code, out = run(command)
        decision = ""
        if out:
            decision = json.loads(out).get("hookSpecificOutput", {}).get("permissionDecision", "")
        ok = code == 0 and decision == "deny"
        failures += 0 if ok else 1
        print(("ok   deny  " if ok else "FAIL block ") + repr(command))
    for command in ALLOW:
        code, out = run(command)
        ok = code == 0 and out == ""
        failures += 0 if ok else 1
        print(("ok   allow " if ok else "FAIL allow ") + repr(command))
    print("\n%d failures" % failures)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
