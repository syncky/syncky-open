exec 3>&1 >/dev/null 2>&1
set +eux
export LC_ALL=C SYNCKY_AGENT_HOME="${SYNCKY_AGENT_HOME:-$HOME/.syncky-agent}"
mode=${1:-install}
case "$mode" in
  refresh) ;;
  install) failed=service-unavailable ;;
  verify) failed=service-unverified ;;
  remove) failed=service-remove-failed ;;
  *) exit 2 ;;
esac
replaced=; legacy=; supervisor=none; user_id=$(id -u); gui=gui/$user_id; name=syncky-agent; live=; registered=; changed_linger=; enabling=
result() { printf '%s %s\n' "$1" "$supervisor" >&3; exit 0; }
fail() { [ -z "$changed_linger" ] || timeout 30 loginctl --no-ask-password disable-linger "$user_id"; result "$failed"; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
quote() { escaped=$(printf '%s.' "$1" | sed "s/'/'\\\\''/g"); printf "'%s'" "${escaped%.}"; }
reserve() { (set -C; : >"$1"); }
[ "$SYNCKY_AGENT_HOME" = "$HOME/.syncky-agent" ] || { sum=$(printf '%s' "$SYNCKY_AGENT_HOME" | cksum) || fail; name=$name-${sum%% *}; }
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$user_id}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
home_line="export SYNCKY_AGENT_HOME=$(quote "$SYNCKY_AGENT_HOME")"
owns_launcher() { [ "$(sed -n '2p' "$launcher")" = "$home_line" ]; }
uninspectable() { [ -d "$1" ] && [ ! -x "$1" ]; }
s6_remnant() { exists "/etc/services.d/$name" || exists "/run/service/$name" || uninspectable /etc/services.d || uninspectable /run/service; }

generate_header() {
  printf '#!/bin/sh\n%s\numask 077\nset -a\n. %s\nset +a\n' "$home_line" "$(quote "$settings")"
}
generate_script() {
  if [ "$#" = 2 ]; then
    npm_search '  sleep 10; exit 69'
    printf 'exec "$node" %s' "$(quote "$2")"
  else
    printf 'exec %s' "$(quote "$1")"
  fi
  printf '%s\n' ' --home "$SYNCKY_AGENT_HOME" receive </dev/null >/dev/null 2>>"$SYNCKY_AGENT_HOME/receive.stderr.log"'
}
set_launcher() { launcher=$HOME/.config/syncky-agent/$name.sh; settings=${launcher%.sh}.env; }
if [ "$mode" = refresh ]; then
  [ "$(uname -s)" != Darwin ] || name=app.syncky.agent${name#syncky-agent}
  set_launcher
  refresh_launcher
  exit $?
fi

if [ "$mode" = install ]; then
  save_path "$PATH"
  node=
  if [ -n "${SYNCKY_RUNNER:-}" ]; then
    set -- "$SYNCKY_RUNNER"
  else
    eval "$(node_search)"
    find_node "$saved_path" || fail
    set -- "$node" "$npm_script"
    [ -f "$2" ] && [ -r "$2" ] || fail
  fi
  case "$1" in /*) [ -f "$1" ] && [ -x "$1" ] || fail ;; *) fail ;; esac
fi

linger() { loginctl show-user "$user_id" --property=Linger; }
trap fail HUP INT TERM
if [ "$(uname -s)" = Darwin ] && { [ "$mode" != install ] || launchctl print "$gui"; }; then
  supervisor=launchd; name=app.syncky.agent${name#syncky-agent}; definition=$HOME/Library/LaunchAgents/$name.plist
  if job=$(launchctl print "$gui/$name"); then
    registered=$(printf '%s\n' "$job" | sed -n 's/^[[:space:]]*path = //p'); [ -n "$registered" ] || fail
  fi
  owns() {
    if [ "$(plutil -extract ProgramArguments.0 raw -o - "$definition")" = /bin/sh ] && [ "$(plutil -extract ProgramArguments.1 raw -o - "$definition")" = "$launcher" ]; then
      owns_launcher
    else
      legacy=yes
      [ "$(plutil -extract EnvironmentVariables.SYNCKY_AGENT_HOME raw -o - "$definition")" = "$SYNCKY_AGENT_HOME" ] || return 1
      arguments=$(plutil -extract ProgramArguments json -o - "$definition") || return 1
      case "$arguments" in *'"--home'*) return 1 ;; *'"receive"'*) ;; *) return 1 ;; esac
    fi
  }
  main_pid() { printf '%s\n' "$job" | sed -n 's/^[[:space:]]*pid = //p' | sed -n '1p'; }
  running() {
    if job=$(launchctl print "$gui/$name"); then printf '%s\n' "$job" | grep -Eq '^[[:space:]]*state = running$' || return 1
    elif launchctl print "$gui"; then return 1
    else return 2; fi
  }
  start() { if [ -n "$registered" ]; then launchctl kickstart -k "$gui/$name"; else launchctl bootstrap "$gui" "$definition"; fi; }
  unregister() { launchctl bootout "$gui/$name"; rm -f "$definition"; }
  deregister() { { [ -z "$registered" ] || launchctl bootout "$gui/$name"; } && rm -f "$definition"; }
  register() {
    reserve "$definition" || return; registering=yes
    xml_path=$(printf '%s' "$launcher" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')
    printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' "<key>Label</key><string>$name</string>" \
      "<key>ProgramArguments</key><array><string>/bin/sh</string><string>$xml_path</string></array>" \
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>' >"$definition" &&
      launchctl bootstrap "$gui" "$definition"
  }
elif command -v systemctl && command -v loginctl; then
  definition=$HOME/.config/systemd/user/$name.service; unit_exec="ExecStart=/bin/sh %h/.config/syncky-agent/$name.sh"
  if [ "$mode" = install ]; then
    supervisor=systemd
    if [ "$(linger)" != Linger=yes ]; then timeout 30 loginctl --no-ask-password enable-linger "$user_id" || fail; changed_linger=yes; fi
    timeout 10 sh -c 'until systemctl --user is-system-running | grep -Eq "^(running|degraded)$"; do sleep 1; done' || { supervisor=none; fail; }
  else
    systemctl --user is-system-running | grep -Eq '^(running|degraded)$' || { exists "$definition" || s6_remnant || result service-not-found; fail; }
    supervisor=systemd
  fi
  registered=$(systemctl --user show --property=FragmentPath --value "$name") || fail
  no_dropins() { dropins=$(systemctl --user show --property=DropInPaths --value "$name") && [ -z "$dropins" ]; }
  owns() {
    no_dropins || return 1
    if [ "$(sed -n '/^ExecStart=/p' "$definition")" = "$unit_exec" ]; then owns_launcher; return; fi
    legacy=yes
    grep -Eq '^[[:space:]]*ExecStart=.*[[:space:]]receive([[:space:]]|$)' "$definition" || return 1
    ! grep -E '^[[:space:]]*ExecStart=' "$definition" | grep -Fq -- '--home' || return 1
    ! grep -Eq '^[[:space:]]*ExecStart=.*\\[[:space:]]*$' "$definition" || return 1
    saved=$(sed -n -e 's/^[[:space:]]*Environment="SYNCKY_AGENT_HOME=\([^"]*\)"[[:space:]]*$/\1/p' -e 's/^[[:space:]]*Environment=SYNCKY_AGENT_HOME=\([^[:space:]]*\)[[:space:]]*$/\1/p' "$definition")
    case "$saved" in %h/*) saved=$HOME/${saved#%h/} ;; esac
    [ "$saved" = "$SYNCKY_AGENT_HOME" ]
  }
  enabled() { [ "$(systemctl --user is-enabled "$name")" = enabled ]; }
  start() { systemctl --user restart "$name"; }
  running() { case "$(systemctl --user is-active "$name")" in active|reloading) ;; inactive|failed) return 1 ;; *) return 2 ;; esac; }
  main_pid() { systemctl --user show --property=MainPID --value "$name"; }
  unregister() { [ -z "$enabling" ] || systemctl --user disable --now "$name"; rm -f "$definition"; systemctl --user daemon-reload; }
  deregister() { systemctl --user disable --now "$name" && { systemctl --user reset-failed "$name" || :; } && rm -f "$definition" && systemctl --user daemon-reload; }
  register() {
    reserve "$definition" || return; registering=yes
    printf '%s\n' '[Service]' "$unit_exec" 'Restart=on-failure' 'RestartPreventExitStatus=1 3' 'RestartSec=10' '[Install]' 'WantedBy=default.target' >"$definition" &&
      systemctl --user daemon-reload && no_dropins && enabling=yes && systemctl --user enable --now "$name"
  }
elif [ -d /etc/services.d ] && [ -w /etc/services.d ] && [ -d /run/service ] && [ -w /run/service ] && ps -e -o comm= | grep -Eq '(^|[ /])s6-svscan$'; then
  supervisor=s6; definition=/etc/services.d/$name; live=/run/service/$name; live_created=
  owns_run() { [ -f "$1/run" ] && grep -Fxq -e "$home_line" -e "export SYNCKY_AGENT_HOME=\"$SYNCKY_AGENT_HOME\"" "$1/run"; }
  owns() { owns_run "$definition" && owns_run "$live"; }
  main_pid() { s6-svstat -o pid "$live"; }
  start() { s6-svc -r "$live" && s6-svc -u "$live"; }
  running() { case "$(s6-svstat -o up "$live")" in true) ;; false) return 1 ;; *) return 2 ;; esac; }
  unregister() { if [ -n "$live_created" ]; then s6-svc -d "$live"; rm -rf "$live"; s6-svscanctl -an /run/service; fi; rm -rf "$definition"; }
  deregister() { { ! exists "$live" || s6-svc -wd -T 5000 -d "$live"; } && rm -rf "$definition" "$live" && s6-svscanctl -an /run/service; }
  register() {
    mkdir "$definition" || return; registering=yes; mkdir "$live" || return; live_created=yes
    ln -s "$launcher" "$definition/run" && ln -s "$launcher" "$live/run" && s6-svscanctl -a /run/service
  }
else
  [ "$mode" != install ] || fail
  ! s6_remnant || fail
  result service-not-found
fi
set_launcher
if [ "$supervisor" = s6 ] && exists "$live/run"; then
  [ "$(command -p readlink "$live/run")" = "$launcher" ] || legacy=yes
fi
sample() {
  running || return $?
  main=$(main_pid) || return 2
  case "$main" in ''|*[!0-9]*) return 2 ;; 0) return 1 ;; esac
}
healthy() {
  sample || return $?
  first=$main
  sleep 2
  sample || return $?
  [ "$main" = "$first" ] || return 1
  args=$(ps -p "$main" -o args= -w -w) || args=
  [ -n "$args" ] || args=$(command -p tr '\000' ' ' <"/proc/$main/cmdline") || args=
  if [ -z "$args" ]; then
    sleep 10
    sample || return $?
    [ "$main" = "$first" ] || return 1
  fi
  case "$args" in *"$launcher"*) return 1 ;; *./run*) [ -n "$legacy" ] || return 1 ;; esac
  return 0
}
verify() {
  case "$supervisor" in
    systemd) enabled && [ "$(linger)" = Linger=yes ] || return 1 ;;
    s6) [ ! -e "$definition/down" ] && [ "$(s6-svstat -o up,wantedup,normallyup "$live")" = 'true true true' ] || return 1 ;;
  esac
  healthy
}

if [ "$mode" != install ]; then
  case "$registered" in
    '') exists "$definition" || { [ -n "$live" ] && exists "$live"; } || result service-not-found ;;
    "$HOME"/*) definition=$registered ;;
    *) fail ;;
  esac
  if [ "$supervisor" = s6 ]; then
    owns() { { ! exists "$definition" || owns_run "$definition"; } && { ! exists "$live" || owns_run "$live"; }; }
  else
    [ -f "$definition" ] || fail
  fi
  owns || fail
  if [ "$mode" = verify ]; then healthy; case $? in 0) result service-running ;; 1) result service-stopped ;; esac; fail; fi
  deregister || fail
  if owns_launcher; then rm -f "$launcher" "$settings" || fail; fi
  result service-removed
fi

definition=${registered:-$definition}; reused=; registering=
if exists "$definition" || { [ -n "$live" ] && exists "$live"; } || [ -n "$registered" ]; then
  { [ "$supervisor" = s6 ] || [ -f "$definition" ]; } && owns || fail
  [ -n "$legacy" ] || refresh_launcher || fail
  [ -z "$replaced" ] && verify && result service-reused
  [ "$supervisor" != s6 ] || [ -z "$legacy" ] || fail
  [ "$supervisor" != systemd ] || enabled || fail
  reused=yes
elif exists "$launcher"; then
  owns_launcher && rm -f "$settings" || fail
else
  rm -f "$settings" || fail
fi

pid_file=$SYNCKY_AGENT_HOME/receive.pid; pid=$(cat "$pid_file"); stopped=
case "$pid" in ''|0*|1|*[!0-9]*) ;; *) if kill -0 "$pid"; then
  case "$(ps -p "$pid" -o args= -w -w)" in *" --home $SYNCKY_AGENT_HOME receive"|*" receive --home $SYNCKY_AGENT_HOME") ;; *) fail ;; esac
  kill -TERM "$pid" || fail
  for attempt in 1 2 3 4 5; do kill -0 "$pid" || break; sleep 1; done
  kill -0 "$pid" && fail; stopped=$pid
fi ;; esac
wait_ready() { for attempt in 1 2 3 4 5 6 7 8 9 10; do verify && return; sleep 1; done; verify; }
finish() { [ -z "$stopped" ] || [ "$(cat "$pid_file")" != "$stopped" ] || rm -f "$pid_file"; result "$1"; }
if [ -n "$reused" ]; then
  start && wait_ready && finish service-reused
  [ "$supervisor" != systemd ] || systemctl --user stop "$name"; fail
fi

umask 077
mkdir -p "${launcher%/*}" "${definition%/*}" && chmod 700 "${launcher%/*}" && reserve "$settings" || fail
rollback() { [ -z "$registering" ] || unregister; rm -f "$launcher" "$settings"; fail; }
trap rollback HUP INT TERM
awk 'BEGIN { q=sprintf("%c",39); for (k in ENVIRON) if (k ~ /^SYNCKY_[A-Za-z0-9_]*$/) { v=ENVIRON[k]; gsub(q,q "\\" q q,v); printf "%s=%s%s%s\n",k,q,v,q } }' >"$settings" || rollback
write_launcher "$@" || rollback
register && wait_ready || rollback
finish service-installed
