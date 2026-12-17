#!/usr/bin/env bash
# Restart the Agent Manager server in one fixed iTerm tab.
#
# First install on an unused hub only: scripts/restart-server.sh --hub-install <trusted-login> [--control]
# Usage: scripts/restart-server.sh [--dry-run] [--no-build] [--iterm-only]
#   --dry-run    Print every step and the AppleScript. Do not build, back up, stop or start anything.
#   --no-build   Skip `npm run -s build`.
#   --iterm-only Run only step 4 (find or create the iTerm tab). For testing the AppleScript:
#                set AM_ITERM_VAR=user.amServerTest, AM_TAB_NAME=am-test-server, AM_START_CMD='echo am-test'.
#
# Environment: AM_SERVER_DIR (default $HOME/agent_manager-live), AM_PORT (default 7777),
#              AM_ITERM_VAR (default user.amServer), AM_TAB_NAME (default "agent-manager server"),
#              AM_START_CMD (default: cd <dir> && AM_PORT=<port> npm start),
#              AM_CODEX_SECOND_WORKERS (0 or 1; overrides server.env for this restart).
# Persistent setting: ~/.config/agent-manager/server.env may hold one line,
# AM_CODEX_SECOND_WORKERS=1, to keep Codex background workers on across restarts.
# Lines starting with # and blank lines are ignored; any other line is an error.
# The script never reads, prints or passes the access token.
set -euo pipefail

if [[ "${1:-}" == "--hub-install" ]]; then
  [[ $# == 2 || ( $# == 3 && "${3:-}" == "--control" ) ]] || { echo "usage: $0 --hub-install <trusted-login> [--control]" >&2; exit 2; }
  exec node "$(dirname "$0")/hub.ts" install "${@:2}"
fi

AM_SERVER_DIR="${AM_SERVER_DIR:-$HOME/agent_manager-live}"
AM_PORT="${AM_PORT:-7777}"
AM_ITERM_VAR="${AM_ITERM_VAR:-user.amServer}"
AM_TAB_NAME="${AM_TAB_NAME:-agent-manager server}"
AM_ITERM_PROFILE="agent-manager server"
ITERM_DYNAMIC_PROFILES_DIR="$HOME/Library/Application Support/iTerm2/DynamicProfiles"
ITERM_PROFILE_FILE="$ITERM_DYNAMIC_PROFILES_DIR/agent-manager-server.json"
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
      sed -n '2,/^set /p' "$0" | sed -n '/^#/s/^# \{0,1\}//p'
      exit 0
      ;;
    *)
      echo "error: unknown flag: $arg" >&2
      exit 2
      ;;
  esac
done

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

[[ "$AM_PORT" =~ ^[0-9]+$ ]] || die "AM_PORT must be numeric: $AM_PORT"

# The start command is typed into iTerm, so the caller's environment does not
# reach the server. Carry the one supported setting into the command itself.
SERVER_ENV_FILE="$CONFIG_DIR/server.env"
CODEX_WORKERS="${AM_CODEX_SECOND_WORKERS-}"
CODEX_SOURCE="environment"
if [[ -z "$CODEX_WORKERS" && -f "$SERVER_ENV_FILE" ]]; then
  CODEX_SOURCE="$SERVER_ENV_FILE"
  line_no=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line_no=$((line_no + 1))
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" =~ ^AM_CODEX_SECOND_WORKERS=([01])$ ]] ||
      die "$SERVER_ENV_FILE line $line_no: only AM_CODEX_SECOND_WORKERS=0 or AM_CODEX_SECOND_WORKERS=1 is supported"
    CODEX_WORKERS="${BASH_REMATCH[1]}"
  done <"$SERVER_ENV_FILE"
fi
[[ -z "$CODEX_WORKERS" || "$CODEX_WORKERS" =~ ^[01]$ ]] || die "AM_CODEX_SECOND_WORKERS must be 0 or 1"

if [[ "$CODEX_WORKERS" == 1 ]]; then
  printf -v DEFAULT_START_CMD 'cd %q && AM_PORT=%q AM_CODEX_SECOND_WORKERS=1 npm start' "$AM_SERVER_DIR" "$AM_PORT"
else
  printf -v DEFAULT_START_CMD 'cd %q && AM_PORT=%q npm start' "$AM_SERVER_DIR" "$AM_PORT"
fi
START_CMD="${AM_START_CMD:-$DEFAULT_START_CMD}"

ensure_iterm_profile() {
  local desired
  desired=$(cat <<'JSON'
{
  "Profiles": [
    {
      "Name": "agent-manager server",
      "Guid": "agent-manager-server-tab",
      "Dynamic Profile Parent Name": "Default",
      "Title Components": 1,
      "Allow Title Setting": false
    }
  ]
}
JSON
)
  if ((DRY_RUN)); then
    echo "[dry-run] ensure iTerm2 Dynamic Profile $ITERM_PROFILE_FILE (Title Components=1, Allow Title Setting=false)"
    return 0
  fi
  if [[ -f "$ITERM_PROFILE_FILE" ]] && [[ "$(<"$ITERM_PROFILE_FILE")" == "$desired" ]]; then
    return 0
  fi
  mkdir -p "$ITERM_DYNAMIC_PROFILES_DIR"
  printf '%s\n' "$desired" >"$ITERM_PROFILE_FILE"
  # Give a running iTerm2 process time to pick up the Dynamic Profile via FSEvents.
  sleep 0.5
}

# One AppleScript for find-or-create. It receives marker variable, tab name, profile name
# and command as arguments, so no quoting of the command is needed. It never reads the access token.
read -r -d '' APPLESCRIPT <<'EOF' || true
on run argv
	set markerVar to item 1 of argv
	set tabName to item 2 of argv
	set profileName to item 3 of argv
	set startCmd to item 4 of argv
	set allowLabelFallback to (markerVar is "user.amServer") or (tabName is not "agent-manager server")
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
						tell s
							write text startCmd
							set name to tabName
						end tell
						return "reused existing tab"
					end if
				end repeat
			end repeat
		end repeat
		if allowLabelFallback then
			repeat with wi from 1 to (count of windows)
				set w to window wi
				repeat with ti from 1 to (count of tabs of w)
					set t to tab ti of w
					set tTitle to title of t
					repeat with si from 1 to (count of sessions of t)
						set s to session si of t
						if (name of s is tabName) or (tTitle is tabName) then
							tell s
								set variable named markerVar to "1"
								write text startCmd
								set name to tabName
							end tell
							return "reused existing tab"
						end if
					end repeat
				end repeat
			end repeat
		end if
		try
			if (count of windows) is 0 then
				set newWin to (create window with profile profileName)
				set s to current session of newWin
			else
				tell current window to set newTab to (create tab with profile profileName)
				set s to current session of newTab
			end if
		on error
			delay 0.5
			try
				if (count of windows) is 0 then
					set newWin to (create window with profile profileName)
					set s to current session of newWin
				else
					tell current window to set newTab to (create tab with profile profileName)
					set s to current session of newTab
				end if
			on error
				if (count of windows) is 0 then
					set newWin to (create window with default profile)
					set s to current session of newWin
				else
					tell current window to set newTab to (create tab with default profile)
					set s to current session of newTab
				end if
			end try
		end try
		tell s
			set variable named markerVar to "1"
			write text startCmd
			set name to tabName
		end tell
		return "created new tab"
	end tell
end run
EOF

start_in_iterm() {
  ensure_iterm_profile
  if ((DRY_RUN)); then
    echo "[dry-run] osascript - '$AM_ITERM_VAR' '$AM_TAB_NAME' '$AM_ITERM_PROFILE' '$START_CMD' with this AppleScript:"
    printf '%s\n' "$APPLESCRIPT"
  else
    osascript - "$AM_ITERM_VAR" "$AM_TAB_NAME" "$AM_ITERM_PROFILE" "$START_CMD" <<<"$APPLESCRIPT"
  fi
}

if ((ITERM_ONLY)); then
  step "4. Find or create the iTerm tab (marker $AM_ITERM_VAR, label $AM_TAB_NAME)"
  start_in_iterm
  exit 0
fi

# The main checkout is the parent of the shared git dir, even when this script runs from a worktree.
SCRIPT_DIR="$(cd "$(dirname -- "$0")" && pwd)"
COMMON_DIR="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON_DIR")"

# 1. Server folder: a detached worktree at origin/main, built.
step "1. Server folder $AM_SERVER_DIR"
if [[ ! -d "$AM_SERVER_DIR" ]]; then
  run git -C "$MAIN_CHECKOUT" fetch origin main
  run git -C "$MAIN_CHECKOUT" worktree add --detach "$AM_SERVER_DIR" origin/main
fi
run git -C "$AM_SERVER_DIR" fetch
run git -C "$AM_SERVER_DIR" checkout --detach origin/main
if [[ ! -e "$AM_SERVER_DIR/node_modules" && ! -L "$AM_SERVER_DIR/node_modules" ]]; then
  run ln -s "$MAIN_CHECKOUT/node_modules" "$AM_SERVER_DIR/node_modules"
fi
if ((NO_BUILD)); then
  echo "skip build (--no-build)"
else
  if ((DRY_RUN)); then
    printf '[dry-run] (cd %s && npm run -s build)\n' "$AM_SERVER_DIR"
  else
    (cd "$AM_SERVER_DIR" && npm run -s build) || die "build failed in $AM_SERVER_DIR"
  fi
fi

# 2. Backup of the registry, checked with integrity_check.
step "2. Backup of $DB"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$CONFIG_DIR/backups/registry-$STAMP.db"
if ((DRY_RUN)); then
  echo "[dry-run] umask 077; mkdir -p $CONFIG_DIR/backups"
  echo "[dry-run] sqlite3 -cmd '.timeout 5000' $DB \".backup '$BACKUP'\""
  echo "[dry-run] sqlite3 $BACKUP 'PRAGMA integrity_check'  (must print: ok)"
else
  command -v sqlite3 >/dev/null 2>&1 || die "sqlite3 not found"
  [[ -f "$DB" ]] || die "registry not found: $DB"
  (
    umask 077
    mkdir -p "$CONFIG_DIR/backups"
    sqlite3 -cmd ".timeout 5000" "$DB" ".backup '$BACKUP'"
  ) || die "sqlite3 backup failed for $DB"
  [[ -s "$BACKUP" ]] || die "backup file missing or empty: $BACKUP"
  CHECK="$(sqlite3 "$BACKUP" 'PRAGMA integrity_check')" || die "integrity_check failed on $BACKUP"
  [[ "$CHECK" == "ok" ]] || die "integrity_check on $BACKUP printed: $CHECK"
  echo "backup ok: $BACKUP"
fi

# 3. Stop the old server: only the verified listener PID, never pkill.
step "3. Stop the server on port $AM_PORT"
if ((DRY_RUN)); then
  echo "[dry-run] PID=\$(lsof -tiTCP:$AM_PORT -sTCP:LISTEN); verify 'ps -o command= -p PID' matches 'node ... server/main.ts'"
  echo "[dry-run] kill PID; wait up to 15 s for the port to be free and PID to exit"
else
  PIDS="$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN 2>/dev/null | sort -u || true)"
  if [[ -z "$PIDS" ]]; then
    echo "nothing listens on port $AM_PORT; nothing to stop"
  else
    PID_COUNT="$(wc -w <<<"$PIDS" | tr -d '[:space:]')"
    [[ "$PID_COUNT" -eq 1 ]] || die "more than one listener on port $AM_PORT: $(tr '\n' ' ' <<<"$PIDS")"
    OLD_PID="$(tr -d '[:space:]' <<<"$PIDS")"
    [[ "$OLD_PID" =~ ^[0-9]+$ ]] || die "unexpected PID from lsof: '$PIDS'"
    OLD_CMD="$(ps -o command= -p "$OLD_PID" 2>/dev/null | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true)"
    [[ -n "$OLD_CMD" ]] || die "could not read command line for PID $OLD_PID on port $AM_PORT; not stopping it"
    [[ "$OLD_CMD" =~ ^([^[:space:]]*/)?node([[:space:]].*)?[[:space:]]([^[:space:]]*/)?server/main\.ts$ ]] || die "PID $OLD_PID on port $AM_PORT runs '$OLD_CMD', not 'node ... server/main.ts'; not stopping it"
    kill "$OLD_PID"
    for _ in $(seq 1 30); do
      if [[ -z "$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN 2>/dev/null || true)" ]] && ! kill -0 "$OLD_PID" 2>/dev/null; then
        break
      fi
      sleep 0.5
    done
    [[ -z "$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN 2>/dev/null || true)" ]] || die "port $AM_PORT still busy 15 s after stopping PID $OLD_PID"
    ! kill -0 "$OLD_PID" 2>/dev/null || die "PID $OLD_PID still running 15 s after SIGTERM"
    echo "stopped PID $OLD_PID"
  fi
fi

# 4. Start in the fixed iTerm tab.
step "4. Start in iTerm (marker $AM_ITERM_VAR, label $AM_TAB_NAME)"
start_in_iterm

# 5. Wait for HTTP 200, then report.
step "5. Wait up to 60 s for http://127.0.0.1:$AM_PORT/"
if ((DRY_RUN)); then
  echo "[dry-run] curl --noproxy 127.0.0.1,localhost -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$AM_PORT/  (until 200)"
  echo "[dry-run] print new PID, its cwd and commit"
  exit 0
fi
CODE=""
for _ in $(seq 1 60); do
  CODE="$(curl --noproxy 127.0.0.1,localhost -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AM_PORT/" || true)"
  [[ "$CODE" == "200" ]] && break
  sleep 1
done
[[ "$CODE" == "200" ]] || die "server did not answer 200 on port $AM_PORT within 60 s (last code: ${CODE:-none})"
NEW_PID="$(lsof -tiTCP:"$AM_PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
NEW_CWD=""
if [[ -n "$NEW_PID" ]]; then
  NEW_CWD="$(lsof -a -p "$NEW_PID" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true)"
fi
echo "PID:    $NEW_PID"
echo "cwd:    $NEW_CWD"
echo "commit: $(git -C "$AM_SERVER_DIR" rev-parse --short HEAD)"
if [[ -n "${AM_START_CMD:-}" ]]; then
  echo "codex workers: set by AM_START_CMD"
elif [[ "$CODEX_WORKERS" == 1 ]]; then
  echo "codex workers: on ($CODEX_SOURCE)"
else
  echo "codex workers: off"
fi
