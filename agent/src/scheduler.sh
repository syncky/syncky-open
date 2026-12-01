exec 3>&1 >/dev/null 2>&1
set +eux
export LC_ALL=C SYNCKY_AGENT_HOME="${SYNCKY_AGENT_HOME:-$HOME/.syncky-agent}"
mode=${1:-install}
case "$mode" in
  install) failed=scheduler-unavailable ;;
  verify) failed=scheduler-unverified ;;
  remove) failed=scheduler-remove-failed ;;
  *) exit 2 ;;
esac
host=none; name=syncky-receiver; job=; wrote=; script=; settings_created=; backup=; backup_created=
result() { printf '%s %s\n' "$1" "$host" >&3; exit 0; }
t() { if command -v timeout >/dev/null; then timeout 30 "$@"; else "$@"; fi; }
fail() {
  if [ -n "$wrote" ]; then
    j=$(list) && job=$j; [ -z "$job" ] || drop; rm -f "$script"
    if [ -n "$settings_created" ]; then rm -f "$settings"; rm -f "$backup"
    elif [ -n "$backup_created" ] && cat "$backup" >"$settings"; then rm -f "$backup"; fi
  fi
  result "$failed"
}
exists() { [ -e "$1" ] || [ -L "$1" ]; }
quote() { escaped=$(printf '%s.' "$1" | sed "s/'/'\\\\''/g"); printf "'%s'" "${escaped%.}"; }
[ "$SYNCKY_AGENT_HOME" = "$HOME/.syncky-agent" ] || { sum=$(printf '%s' "$SYNCKY_AGENT_HOME" | cksum) || fail; name=$name-${sum%% *}; }
node=$(command -v node) || fail
settings=$HOME/.config/syncky-agent/$name.env
home_line="export SYNCKY_AGENT_HOME=$(quote "$SYNCKY_AGENT_HOME")"
hermes_home=${HERMES_HOME:-$HOME/.hermes}

find_job() {
  t "$@" | "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).jobs;if(!Array.isArray(a))process.exit(1);const f=a.find(x=>x.name===process.argv[1]);if(f)process.stdout.write(f.id+(f.enabled!==false&&[process.argv[1]+".sh",process.argv[2]].includes(f.script||((f.payload||{}).argv?.length===2&&f.payload.argv[0]==="/bin/sh"?f.payload.argv[1]:""))?"":" stale"))})' "$name" "$script"
}
openclaw_up() { command -v openclaw && find_job openclaw cron list --json >/dev/null; }
hermes_up() { command -v hermes && [ -d "$hermes_home/cron" ] && t hermes cron status | grep -Fq 'Gateway is running'; }
use_openclaw() {
  host=openclaw; script=$HOME/.openclaw/$name.sh
  list() { find_job openclaw cron list --json; }
  drop() { t openclaw cron rm "${job%% *}"; }
  add() { t openclaw cron add --name "$name" --declaration-key "$name" --every 1m --command-argv "$("$node" -e 'process.stdout.write(JSON.stringify(["/bin/sh",process.argv[1]]))' "$script")" --no-deliver; }
}
use_hermes() {
  host=hermes; script=$hermes_home/scripts/$name.sh
  list() { [ ! -e "$hermes_home/cron/jobs.json" ] || find_job cat "$hermes_home/cron/jobs.json"; }
  drop() { t hermes cron remove "${job%% *}"; }
  add() { t hermes cron create "every 1m" --name "$name" --script "$name.sh" --no-agent --deliver local && t hermes cron status | grep -Fq 'Gateway is running'; }
}
owns() { [ -f "$script" ] && [ "$(sed -n '2p' "$script")" = "$home_line" ]; }
drop_all() { for attempt in 1 2 3; do [ -z "$job" ] || drop || return 1; job=$(list) || return 1; done; [ -z "$job" ]; }

if [ "$mode" != install ]; then
  unreachable=; found=; reached=
  for gateway in openclaw hermes; do
    if "${gateway}_up"; then
      "use_$gateway"; reached=${reached:-$host}
      job=$(list) || fail
      [ -n "$job" ] || exists "$script" || continue
      if [ "$mode" = verify ]; then
        [ -n "$job" ] && [ "$job" = "${job%% *}" ] && owns && result scheduler-registered
        fail
      fi
      ! exists "$script" || owns || fail
      drop_all && rm -f "$script" || fail
      found=${found:-$host}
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
  [ -z "$found" ] || { rm -f "$settings" || fail; host=$found; result scheduler-removed; }
  host=${reached:-none}; result scheduler-not-found
fi

if openclaw_up; then use_openclaw; elif hermes_up; then use_hermes; else fail; fi
[ ! -L "$settings" ] || fail
job=$(list) || fail
drop_leftover() { for attempt in 1 2 3; do [ -n "$job" ] && [ "$job" = "${job%% *}" ] || return 0; drop && job=$(list) || return 1; done; }
if [ -n "$job" ] && ! exists "$script"; then drop_leftover || fail; fi
alive() {
  pid=$(cat "$SYNCKY_AGENT_HOME/receive.pid"); case "$pid" in ''|0*|*[!0-9]*) return 1 ;; esac
  case "$(ps -p "$pid" -o args= -w -w)" in *" --home $SYNCKY_AGENT_HOME receive"|*" receive --home $SYNCKY_AGENT_HOME") ;; *) return 1 ;; esac
}
started() { /bin/sh "$script" 3>&-; for attempt in 1 2 3 4 5 6 7 8 9 10; do alive && return; sleep 1; done; return 1; }
if [ -n "$job" ]; then [ "$job" = "${job%% *}" ] && owns && started && result scheduler-reused; fail; fi
! exists "$script" || owns || fail
if [ -n "${SYNCKY_RUNNER:-}" ]; then
  set -- "$SYNCKY_RUNNER"
else
  set -- "$node" "$HOME/.local/share/syncky-agent/node_modules/@syncky/agent/dist/syncky-agent.mjs"
  [ -f "$2" ] && [ -r "$2" ] || fail
fi
case "$1" in /*) [ -f "$1" ] && [ -x "$1" ] || fail ;; *) fail ;; esac
exists "$settings" || settings_created=yes
umask 077; backup=$settings.previous
if [ -z "$settings_created" ]; then
  rm -f "$backup" && (set -C; cat "$settings" >"$backup") || { rm -f "$backup"; fail; }
  backup_created=yes
fi
trap fail HUP INT TERM; wrote=yes
mkdir -p "${script%/*}" "${settings%/*}" && chmod 700 "${settings%/*}" || fail
awk 'BEGIN { q=sprintf("%c",39); for (k in ENVIRON) if (k ~ /^SYNCKY_[A-Za-z0-9_]*$/) { v=ENVIRON[k]; gsub(q,q "\\" q q,v); printf "%s=%s%s%s\n",k,q,v,q } }' >"$settings" || fail
{
  printf '#!/bin/sh\n%s\nexec >/dev/null 2>&1\numask 077\nset -a\n. %s\nset +a\nexport PATH=%s\n' "$home_line" "$(quote "$settings")" "$(quote "$PATH")"
  printf '%s\n' 'ps -e -o pid= -o args= -w -w | while read -r p a; do case " $a" in *" --home $SYNCKY_AGENT_HOME receive"|*" receive --home $SYNCKY_AGENT_HOME")' \
    '  echo "$p" >"$SYNCKY_AGENT_HOME/receive.pid"; exit 3 ;; esac; done; [ $? -ne 3 ] || exit 0'
  printf '%s\n' 'log=$SYNCKY_AGENT_HOME/receive.stderr.log; [ ! -f "$log" ] || [ "$(wc -c <"$log")" -le 1048576 ] || : >"$log"'
  printf '%s' 'if command -v setsid; then set -- setsid nohup; else set -- nohup; fi; "$@"'
  for arg do printf ' %s' "$(quote "$arg")"; done
  printf '%s\n' ' --home "$SYNCKY_AGENT_HOME" receive </dev/null >/dev/null 2>>"$SYNCKY_AGENT_HOME/receive.stderr.log" &' 'echo "$!" >"$SYNCKY_AGENT_HOME/receive.pid"'
} >"$script" && chmod 700 "$script" || fail
add || fail
job=$(list); [ -n "$job" ] || fail
started || fail
rm -f "$backup"
result scheduler-installed
