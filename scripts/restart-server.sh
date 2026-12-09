#!/usr/bin/env bash
# Restart the Agent Manager server in one fixed iTerm tab.
#
# Usage: scripts/restart-server.sh [--dry-run] [--no-build] [--iterm-only]
#   --dry-run    Print every step and the AppleScript. Do not build, back up, stop or start anything.
#   --no-build   Skip `npm run -s build`.
#   --iterm-only Run only step 4 (find or create the iTerm tab). For testing the AppleScript:
#                set AM_ITERM_VAR=user.amServerTest and AM_START_CMD='echo am-test'.
#
# Environment: AM_SERVER_DIR (default $HOME/agent_manager-live), AM_PORT (default 7777),
#              AM_ITERM_VAR (default user.amServer), AM_START_CMD (default: cd "<dir>" && npm start).
# The script never reads, prints or passes the access token.
set -euo pipefail

AM_SERVER_DIR="${AM_SERVER_DIR:-$HOME/agent_manager-live}"
AM_PORT="${AM_PORT:-7777}"
AM_ITERM_VAR="${AM_ITERM_VAR:-user.amServer}"
AM_TAB_NAME="agent-manager server"
CONFIG_DIR="$HOME/.config/agent-manager"
DB="$CONFIG_DIR/registry.db"

DRY_RUN=0
NO_BUILD=0
ITERM_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-build) NO_BUILD=1 ;;
    --iterm-only) ITERM_ONLY=1 ;;
    -h | --help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown flag: $arg" >&2
      exit 2
      ;;
  esac
done

START_CMD="${AM_START_CMD:-cd \"$AM_SERVER_DIR\" && npm start}"

# The main checkout is the parent of the shared git dir, even when this script runs from a worktree.
COMMON_DIR="$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON_DIR")"

step() { printf '\n== %s\n' "$*"; }
# run: execute a command, or only print it in --dry-run mode.
run() {
  if ((DRY_RUN)); then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}
die() {
  echo "error: $*" >&2
  exit 1
}

# One AppleScript for find-or-create. It receives marker variable, tab name and command as arguments,
# so no quoting of the command is needed. It never reads the access token.
read -r -d '' APPLESCRIPT <<'EOF' || true
on run argv
	set markerVar to item 1 of argv
	set tabName to item 2 of argv
	set startCmd to item 3 of argv
	set wasRunning to application "iTerm" is running
	tell application "iTerm"
		if not wasRunning then activate
		repeat with wi from 1 to (count of windows)
			set w to window wi
			repeat with ti from 1 to (count of tabs of w)
				set t to tab ti of w
				repeat with si from 1 to (count of sessions of t)
					set s to session si of t
					tell s to set v to variable named markerVar
					if v is "1" then
						tell s to write text startCmd
						return "reused existing tab"
					end if
				end repeat
			end repeat
		end repeat
		if (count of windows) is 0 then
			create window with default profile
		else
			tell current window to create tab with default profile
		end if
		set s to current session of current window
		tell s
			set variable named markerVar to "1"
			set name to tabName
			write text startCmd
		end tell
		return "created new tab"
	end tell
end run
EOF

start_in_iterm() {
  if ((DRY_RUN)); then
    echo "[dry-run] osascript - '$AM_ITERM_VAR' '$AM_TAB_NAME' '$START_CMD' with this AppleScript:"
    printf '%s\n' "$APPLESCRIPT"
  else
    osascript - "$AM_ITERM_VAR" "$AM_TAB_NAME" "$START_CMD" <<<"$APPLESCRIPT"
  fi
}

if ((ITERM_ONLY)); then
  step "4. Find or create the iTerm tab (marker $AM_ITERM_VAR)"
  start_in_iterm
  exit 0
fi

# 1. Server folder: a detached worktree at origin/main, built.
step "1. Server folder $AM_SERVER_DIR"
if [[ ! -d "$AM_SERVER_DIR" ]]; then
  run git -C "$MAIN_CHECKOUT" worktree add --detach "$AM_SERVER_DIR" origin/main
  run ln -s "$MAIN_CHECKOUT/node_modules" "$AM_SERVER_DIR/node_modules"
fi
run git -C "$AM_SERVER_DIR" fetch
run git -C "$AM_SERVER_DIR" checkout --detach origin/main
if ((NO_BUILD)); then
  echo "skip build (--no-build)"
else
  if ((DRY_RUN)); then
    printf '[dry-run] (cd %s && npm run -s build)\n' "$AM_SERVER_DIR"
  else
    (cd "$AM_SERVER_DIR" && npm run -s build)
  fi
fi

# 2. Backup of the registry, checked with integrity_check.
step "2. Backup of $DB"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$CONFIG_DIR/backups/registry-$STAMP.db"
if ((DRY_RUN)); then
  echo "[dry-run] umask 077; mkdir -p $CONFIG_DIR/backups"
  echo "[dry-run] sqlite3 $DB \".backup '$BACKUP'\""
  echo "[dry-run] sqlite3 $BACKUP 'PRAGMA integrity_check'  (must print: ok)"
else
  umask 077
  [[ -f "$DB" ]] || die "registry not found: $DB"
  mkdir -p "$CONFIG_DIR/backups"
  sqlite3 "$DB" ".backup '$BACKUP'"
  CHECK="$(sqlite3 "$BACKUP" 'PRAGMA integrity_check')"
  [[ "$CHECK" == "ok" ]] || die "integrity_check on $BACKUP printed: $CHECK"
  echo "backup ok: $BACKUP"
fi

# 3. Stop the old server: only the verified listener PID, never pkill.
step "3. Stop the server on port $AM_PORT"
if ((DRY_RUN)); then
  echo "[dry-run] PID=\$(lsof -tiTCP:$AM_PORT -sTCP:LISTEN); require 'ps -o command= -p PID' = 'node server/main.ts'"
  echo "[dry-run] kill PID; wait up to 15 s for the port to be free"
else
  PIDS="$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN || true)"
  if [[ -z "$PIDS" ]]; then
    echo "nothing listens on port $AM_PORT; nothing to stop"
  else
    [[ "$(wc -w <<<"$PIDS")" -eq 1 ]] || die "more than one listener on port $AM_PORT: $(tr '\n' ' ' <<<"$PIDS")"
    OLD_PID="$PIDS"
    OLD_CMD="$(ps -o command= -p "$OLD_PID" | sed 's/^ *//; s/ *$//')"
    [[ "$OLD_CMD" == "node server/main.ts" ]] || die "PID $OLD_PID on port $AM_PORT runs '$OLD_CMD', not 'node server/main.ts'; not stopping it"
    kill "$OLD_PID"
    for _ in $(seq 1 30); do
      [[ -z "$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN || true)" ]] && break
      sleep 0.5
    done
    [[ -z "$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN || true)" ]] || die "port $AM_PORT still busy 15 s after stopping PID $OLD_PID"
    echo "stopped PID $OLD_PID"
  fi
fi

# 4. Start in the fixed iTerm tab.
step "4. Start in iTerm (marker $AM_ITERM_VAR)"
start_in_iterm

# 5. Wait for HTTP 200, then report.
step "5. Wait up to 60 s for http://localhost:$AM_PORT/"
if ((DRY_RUN)); then
  echo "[dry-run] curl -s -o /dev/null -w '%{http_code}' http://localhost:$AM_PORT/  (until 200)"
  echo "[dry-run] print new PID, its cwd and commit"
  exit 0
fi
CODE=""
for _ in $(seq 1 60); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$AM_PORT/" || true)"
  [[ "$CODE" == "200" ]] && break
  sleep 1
done
[[ "$CODE" == "200" ]] || die "server did not answer 200 on port $AM_PORT within 60 s (last code: ${CODE:-none})"
NEW_PID="$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN | head -n 1)"
NEW_CWD="$(lsof -a -p "$NEW_PID" -d cwd -Fn | sed -n 's/^n//p')"
echo "PID:    $NEW_PID"
echo "cwd:    $NEW_CWD"
echo "commit: $(git -C "$AM_SERVER_DIR" rev-parse --short HEAD)"
