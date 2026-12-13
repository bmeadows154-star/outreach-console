#!/usr/bin/env bash
# Apply the Autocomplete CLI's credentials by itself once they exist.
#
#   scripts/autocomplete-watch.sh [timeout-seconds]
#
# The CLI writes AUTOCOMPLETE_API_KEY into the .env of the directory you run it
# in, so that file ($CLI_ENV) is watched alongside this project's own .env; a key
# added by hand is picked up too. When a key appears that has not been applied
# yet — compared by fingerprint with $STAMP — the script rewrites .env (key plus
# the approved website origin, server-only, no VITE_ prefix), restarts the
# console on that origin, and then proves the editor with scripts/check-tab.ts:
# a real suggestion has to arrive over the network and one Tab has to accept it.
#
# The proof drives its own Chromium out of .browser/ (provisioned on first run by
# scripts/browser-setup.sh, which also unpacks the font Chromium needs to accept
# keystrokes); nothing is expected in /tmp.
#
# The key itself is never printed: the log holds only its length and a short
# hash of it.
#
# Overrides:
#   CLI_ENV    file the CLI writes        (default $PWD/.env)
#   ORIGIN     approved frontend origin   (default http://localhost:3000)
#   STATE_DIR  log/fingerprint/console output
#              (default ${TMPDIR:-/tmp}/autocomplete-watch)
#   TAB_CHECK_PASSWORD  the operator password, so the check can sign in
#              (unset = the check reports that it could not sign in)
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CLI_ENV=${CLI_ENV:-$PWD/.env}
APP_ENV=$ROOT/.env
ORIGIN=${ORIGIN:-http://localhost:3000}
STATE_DIR=${STATE_DIR:-${TMPDIR:-/tmp}/autocomplete-watch}
LOG=$STATE_DIR/watch.log
STAMP=$STATE_DIR/fingerprint
CONSOLE_LOG=$STATE_DIR/console.log
TIMEOUT=${1:-1800}

mkdir -p "$STATE_DIR" || { echo "cannot create $STATE_DIR" >&2; exit 1; }

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >>"$LOG"; }

key_from() {
  [ -r "$1" ] || return 0
  sed -n 's/^[[:space:]]*AUTOCOMPLETE_API_KEY=//p' "$1" | head -1 | tr -d '"'"'"'[:space:]'
}

merge_env() {
  local key=$1 tmp
  tmp=$(mktemp "$APP_ENV.XXXXXX") || return 1
  chmod 600 "$tmp"
  grep -vE '^[[:space:]]*#?[[:space:]]*AUTOCOMPLETE_(API_KEY|WEBSITE_ORIGIN)=' "$APP_ENV" >"$tmp"
  printf '\n# Autocomplete for the outreach-draft editor. SERVER ONLY — no VITE_ prefix.\nAUTOCOMPLETE_API_KEY=%s\nAUTOCOMPLETE_WEBSITE_ORIGIN=%s\n' "$key" "$ORIGIN" >>"$tmp"
  mv "$tmp" "$APP_ENV"
}

listening_pid() {
  ss -lptn "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1
}

run_tab_check() {
  # browser:setup is cheap to repeat: it exits at once when the browser, its
  # libraries and its font are in .browser/.
  ( cd "$ROOT" && npm run --silent browser:setup >>"$LOG" 2>&1 ) ||
    say "browser:setup did not finish — run npm run browser:setup by hand to see why, then start the watcher again"
  say "proving the editor: real suggestion, then one Tab"
  ( cd "$ROOT" && OUT_DIR="$STATE_DIR/tab-check" npm run --silent check:tab >>"$LOG" 2>&1 )
  local code=$?
  if [ "$code" -eq 0 ]; then
    say "verified: suggestion shown, one Tab accepted the word"
  elif [ "$code" -eq 2 ]; then
    say "tab check could not run — set TAB_CHECK_PASSWORD and start the watcher again; if the browser is missing, run npm run browser:setup (reason: $STATE_DIR/tab-check/result.json)"
  else
    say "tab check failed — the reason and the next step are above in this log (details: $STATE_DIR/tab-check/result.json)"
  fi
  return "$code"
}

restart_console() {
  local port pid
  port=${ORIGIN##*:}
  pid=$(listening_pid "$port")
  if [ -n "$pid" ]; then
    say "stopping console pid $pid"
    kill "$pid" 2>/dev/null
    pkill -P "$pid" 2>/dev/null
    for _ in $(seq 1 20); do
      [ -n "$(listening_pid "$port")" ] || break
      sleep 0.5
    done
  fi
  ( cd "$ROOT" && setsid nohup npm start >>"$CONSOLE_LOG" 2>&1 </dev/null & )
  for _ in $(seq 1 60); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN/api/health" 2>/dev/null)" = "200" ]; then
      say "console healthy on $ORIGIN"
      return 0
    fi
    sleep 1
  done
  say "console did not become healthy within 60s (see $CONSOLE_LOG)"
  return 1
}

say "watching $CLI_ENV and $APP_ENV for AUTOCOMPLETE_API_KEY (timeout ${TIMEOUT}s)"
deadline=$(( $(date +%s) + TIMEOUT ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  key=$(key_from "$CLI_ENV")
  [ -n "$key" ] || key=$(key_from "$APP_ENV")
  if [ -n "$key" ]; then
    fp=$(printf '%s' "$key" | sha256sum | cut -c1-16)
    if [ "$(cat "$STAMP" 2>/dev/null)" != "$fp" ]; then
      say "credentials found (len=${#key} fp=$fp)"
      if merge_env "$key"; then
        say "merged into $APP_ENV"
        printf '%s' "$fp" >"$STAMP"
        restart_console && run_tab_check && { say "DONE: key applied and the editor accepted a suggestion with Tab"; exit 0; }
      else
        say "could not rewrite $APP_ENV"
      fi
    fi
  fi
  sleep 2
done
say "timed out after ${TIMEOUT}s with no new key — start the watcher again when the CLI is ready to write one"
exit 1
