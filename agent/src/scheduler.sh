exec 3>&1 >/dev/null 2>&1
set +eux
export LC_ALL=C SYNCKY_AGENT_HOME="${SYNCKY_AGENT_HOME:-$HOME/.syncky-agent}"
mode=${1:-install}
case "$mode" in
  refresh) ;;
  install) failed=scheduler-unavailable ;;
  verify) failed=scheduler-unverified ;;
  remove) failed=scheduler-remove-failed ;;
  *) exit 2 ;;
esac
host=none; name=syncky-receiver; job=; wrote=; launcher=; settings_created=; backup=; backup_created=; lock_taken=
result() { printf '%s\n' "$1 ${2:-$host}" >&3; exit 0; }
t() { if command -v timeout >/dev/null; then timeout 30 "$@"; else "$@"; fi; }
fail() {
  if [ -n "$wrote" ]; then
    for retry in 0 1 2 3; do
      [ "$retry" = 0 ] || sleep 1
      if j=$(list) && [ -n "$j" ]; then job=$j; break; fi
      [ -z "$job" ] || break
    done
    [ -z "$job" ] || drop; rm -f "$launcher"
    if [ -n "$settings_created" ]; then rm -f "$settings"; rm -f "$backup"
    elif [ -n "$backup_created" ] && cat "$backup" >"$settings"; then rm -f "$backup"; fi
  fi
  result "$failed"
}
exists() { [ -e "$1" ] || [ -L "$1" ]; }
quote() { escaped=$(printf '%s.' "$1" | sed "s/'/'\\\\''/g"); printf "'%s'" "${escaped%.}"; }
[ "$SYNCKY_AGENT_HOME" = "$HOME/.syncky-agent" ] || { sum=$(printf '%s' "$SYNCKY_AGENT_HOME" | cksum) || fail; name=$name-${sum%% *}; }
settings=$HOME/.config/syncky-agent/$name.env
lock=${settings%.env}.lock
home_line="export SYNCKY_AGENT_HOME=$(quote "$SYNCKY_AGENT_HOME")"
hermes_home=${HERMES_HOME:-$HOME/.hermes}

clear_stale_lock() {
  "$node" -e '
const { statSync, readFileSync, unlinkSync, rmdirSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const lock = resolve(process.argv[1]);
try {
  process.chdir(lock);
  const dir = statSync(".");
  const age = Date.now() - dir.mtimeMs;
  if (age <= 330000) {
    let owner = "";
    try { owner = readFileSync("pid", "utf8").trim(); } catch (error) {
      if (error.code !== "ENOENT") process.exit(1);
    }
    const pid = Number(owner);
    if (/^[0-9]+$/.test(owner) && pid > 0 && pid <= 0x7fffffff) {
      try { process.kill(pid, 0); process.exit(1); } catch (error) {
        if (error.code !== "ESRCH") process.exit(1);
      }
    } else if (age <= 5000) process.exit(1);
  }
  const current = statSync(lock);
  if (current.dev !== dir.dev || current.ino !== dir.ino || current.mtimeMs !== dir.mtimeMs) process.exit(1);
  try { unlinkSync("pid"); } catch {}
  try {
    process.chdir(dirname(lock));
    const remaining = statSync(lock);
    if (remaining.dev === dir.dev && remaining.ino === dir.ino) rmdirSync(lock);
  } catch {}
} catch { process.exit(1); }
' "$lock"
}

take_lock() {
  lock_attempt=0
  while [ "$lock_attempt" -lt 120 ]; do
    lock_attempt=$((lock_attempt + 1))
    if mkdir "$lock" && (set -C; printf '%s\n' "$$" >"$lock/pid"); then
      lock_taken=yes
      return
    fi
    [ "$mode" != refresh ] || exit 0
    clear_stale_lock && continue
    [ "$lock_attempt" -eq 120 ] || sleep 1
  done
  fail
}

find_job() {
  t "$@" | "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).jobs;if(!Array.isArray(a))process.exit(1);const f=a.find(x=>x.name===process.argv[1]);if(f)process.stdout.write(f.id+(f.enabled!==false&&[process.argv[1]+".sh",process.argv[2]].includes(f.script||((f.payload||{}).argv?.length===2&&f.payload.argv[0]==="/bin/sh"?f.payload.argv[1]:""))?"":" stale"))})' "$name" "$launcher"
}
openclaw_up() { command -v openclaw && find_job openclaw cron list --json >/dev/null; }
hermes_up() { command -v hermes && [ -d "$hermes_home/cron" ] && t hermes cron status | grep -Fq 'Gateway is running'; }
use_openclaw() {
  host=openclaw; launcher=$HOME/.openclaw/$name.sh
  list() { find_job openclaw cron list --json; }
  drop() { t openclaw cron rm "${job%% *}"; }
  add() { t openclaw cron add --name "$name" --declaration-key "$name" --every 1m --command-argv "$("$node" -e 'process.stdout.write(JSON.stringify(["/bin/sh",process.argv[1]]))' "$launcher")" --no-deliver; }
}
use_hermes() {
  host=hermes; launcher=$hermes_home/scripts/$name.sh
  list() { [ ! -e "$hermes_home/cron/jobs.json" ] || find_job cat "$hermes_home/cron/jobs.json"; }
  drop() { t hermes cron remove "${job%% *}"; }
  add() { t hermes cron create "every 1m" --name "$name" --script "$name.sh" --no-agent --deliver local && t hermes cron status | grep -Fq 'Gateway is running'; }
}
owns_launcher() { [ -f "$launcher" ] && [ "$(sed -n '2p' "$launcher")" = "$home_line" ]; }
drop_all() { for attempt in 1 2 3; do [ -z "$job" ] || drop || return 1; job=$(list) || return 1; done; [ -z "$job" ]; }

receiver_owner='
const { readdirSync, readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const home = process.env.SYNCKY_AGENT_HOME;
const directory = home + "/.receiver.lock";
process.exitCode = 1;
for (const file of readdirSync(directory)) {
  if (!/^[1-9][0-9]*-[a-f0-9]+\.json$/.test(file)) continue;
  let owner;
  try { owner = JSON.parse(readFileSync(directory + "/" + file, "utf8")); } catch { continue; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || owner.role === "once") continue;
  const pid = String(owner.pid);
  const ps = spawnSync("ps", ["-p", pid, "-o", "args=", "-w", "-w"], { encoding: "utf8" });
  if (ps.status !== 0) continue;
  const args = ps.stdout.replace(/\n$/, "");
  if (!args.includes(" receive") || args.includes(" --once")) continue;
  if (args.includes("--home") && !(" " + args + " ").includes(" --home " + home + " ")) continue;
  process.stdout.write(pid);
  process.exitCode = 0;
  break;
}
'
generate_header() {
  printf '#!/bin/sh\n%s\nexec >/dev/null 2>&1\numask 077\nset -a\n. %s\nset +a\n' "$home_line" "$(quote "$settings")"
}
generate_script() {
  if [ "$#" = 2 ]; then
    npm_search '  exit 69'
    check=
  else
    node_search
    check='find_node && '
  fi
  printf 'if [ -d "$SYNCKY_AGENT_HOME/.receiver.lock" ] && %spid=$("$node" -e %s); then\n' "$check" "$(quote "$receiver_owner")"
  printf '%s\n' '  printf "%s\n" "$pid" >"$SYNCKY_AGENT_HOME/receive.pid"; exit 0' 'fi'
  printf '%s\n' 'ps -e -o pid= -o args= -w -w | while read -r p a; do case " $a" in' \
    '  *" --once"*) ;;' \
    '  *" --home $SYNCKY_AGENT_HOME receive"|*" receive --home $SYNCKY_AGENT_HOME")' \
    '    echo "$p" >"$SYNCKY_AGENT_HOME/receive.pid"; exit 3 ;; esac; done; [ $? -ne 3 ] || exit 0'
  [ "$#" = 2 ] || printf '%s\n' "$log_setup"
  printf '%s' 'if command -v setsid; then set -- setsid nohup; else set -- nohup; fi; "$@"'
  if [ "$#" = 2 ]; then printf ' "$node" %s' "$(quote "$2")"; else printf ' %s' "$(quote "$1")"; fi
  printf '%s\n' ' --home "$SYNCKY_AGENT_HOME" receive </dev/null >/dev/null 2>>"$SYNCKY_AGENT_HOME/receive.stderr.log" &' 'echo "$!" >"$SYNCKY_AGENT_HOME/receive.pid"'
}

umask 077
release_lock() {
  [ -n "$lock_taken" ] && [ "$(cat "$lock/pid")" = "$$" ] || return 0
  rm -f "$lock/pid"
  command -p rmdir "$lock"
}
trap release_lock EXIT
if [ "$mode" = refresh ]; then
  trap 'exit 1' HUP INT TERM
  take_lock
  for launcher in "$HOME/.openclaw/$name.sh" "$hermes_home/scripts/$name.sh"; do
    refresh_launcher || exit 1
  done
  exit 0
fi
trap fail HUP INT TERM
eval "$(node_search)"
if [ "$mode" = install ]; then
  save_path "$PATH"
  find_node "$saved_path" || fail
else
  find_node || node=$(command -v node) || fail
fi

if [ "$mode" != install ]; then
  if [ "$mode" = remove ]; then
    mkdir -p "${settings%/*}" || fail
    take_lock
  fi
  unreachable=; found=; reached=
  for gateway in openclaw hermes; do
    if "${gateway}_up"; then
      "use_$gateway"; reached=${reached:-$host}
      job=$(list) || fail
      [ -n "$job" ] || exists "$launcher" || continue
      if [ "$mode" = verify ]; then
        [ -n "$job" ] && [ "$job" = "${job%% *}" ] && owns_launcher && result scheduler-registered
        fail
      fi
      ! exists "$launcher" || owns_launcher || fail
      drop_all && rm -f "$launcher" || fail
      found=${found:+$found }$host
    else
      case "$gateway" in openclaw) left=$HOME/.openclaw/$name.sh ;; *) left=$hermes_home/scripts/$name.sh ;; esac
      ! exists "$left" || unreachable=yes
      if [ "$gateway" = hermes ]; then
        for path in "$hermes_home" "$hermes_home/cron" "$hermes_home/cron/jobs.json"; do
          if [ -L "$path" ] && [ ! -e "$path" ]; then unreachable=yes; elif [ -d "$path" ] && [ ! -x "$path" ]; then unreachable=yes; fi
        done
        if [ -e "$hermes_home/cron/jobs.json" ]; then stored=$(find_job cat "$hermes_home/cron/jobs.json") && [ -z "$stored" ] || unreachable=yes; fi
      fi
    fi
  done
  host=none; [ -z "$unreachable" ] || fail
  [ -z "$found" ] || { rm -f "$settings" || fail; result scheduler-removed "$found"; }
  host=${reached:-none}; result scheduler-not-found
fi

if openclaw_up; then use_openclaw; elif hermes_up; then use_hermes; else fail; fi
mkdir -p "${settings%/*}" || fail
take_lock
[ ! -L "$settings" ] || fail
job=$(list) || fail
drop_leftover() { for attempt in 1 2 3; do [ -n "$job" ] && [ "$job" = "${job%% *}" ] || return 0; drop && job=$(list) || return 1; done; }
if [ -n "$job" ] && ! exists "$launcher"; then drop_leftover || fail; fi
alive() {
  pid=$(cat "$SYNCKY_AGENT_HOME/receive.pid")
  case "$pid" in
    ''|0*|*[!0-9]*) ;;
    *) case "$(ps -p "$pid" -o args= -w -w)" in
         *" --once"*) ;;
         *" --home $SYNCKY_AGENT_HOME receive"|*" receive --home $SYNCKY_AGENT_HOME") return 0 ;;
       esac ;;
  esac
  [ -d "$SYNCKY_AGENT_HOME/.receiver.lock" ] && pid=$("$node" -e "$receiver_owner") || return 1
  printf '%s\n' "$pid" >"$SYNCKY_AGENT_HOME/receive.pid"
}
started() {
  /bin/sh "$launcher" 3>&-
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    alive && return 0
    sleep 1
    attempt=$((attempt + 1))
  done
  return 1
}
if [ -n "${SYNCKY_RUNNER:-}" ]; then
  set -- "$SYNCKY_RUNNER"
else
  set -- "$node" "$npm_script"
  [ -f "$2" ] && [ -r "$2" ] || set --
fi
case "${1:-}" in /*) [ -f "$1" ] && [ -x "$1" ] || set -- ;; *) set -- ;; esac
if [ -n "$job" ]; then
  [ "$job" = "${job%% *}" ] && owns_launcher || fail
  if [ "$#" -gt 0 ]; then
    update_launcher "$@" || fail
  fi
  started && result scheduler-reused
  fail
fi
! exists "$launcher" || owns_launcher || fail
[ "$#" -gt 0 ] || fail
exists "$settings" || settings_created=yes
backup=$settings.previous
if [ -z "$settings_created" ]; then
  rm -f "$backup" && (set -C; cat "$settings" >"$backup") || { rm -f "$backup"; fail; }
  backup_created=yes
fi
wrote=yes
mkdir -p "${launcher%/*}" && chmod 700 "${settings%/*}" || fail
awk 'BEGIN { q=sprintf("%c",39); for (k in ENVIRON) if (k ~ /^SYNCKY_[A-Za-z0-9_]*$/) { v=ENVIRON[k]; gsub(q,q "\\" q q,v); printf "%s=%s%s%s\n",k,q,v,q } }' >"$settings" || fail
write_launcher "$@" || fail
add || fail
job=$(list) && [ -n "$job" ] || fail
started || fail
rm -f "$backup"
result scheduler-installed
