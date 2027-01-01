node_search() {
  cat <<'END'
owned_node_path() {
  read -r permissions links owner rest <<INFO
$1
INFO
  [ "$owner" = 0 ] || [ "$owner" = "$node_uid" ]
}
safe_mode() {
  path=$1
  parent=${1%/*}
  while :; do
    mode_line=$(LC_ALL=C command -p ls -ldLn "$path") || return 1
    case "$mode_line" in ????????-*|d???????w[tT]*) ;; *) return 1 ;; esac
    if [ "$2" != hint ] && { [ "$path" = "$1" ] || [ "$path" = "$parent" ]; }; then
      owned_node_path "$mode_line" || return 1
      if [ -L "$path" ]; then
        owned_node_path "$(LC_ALL=C command -p ls -ldn "$path")" || return 1
      fi
    fi
    [ "$path" != / ] || return 0
    path=${path%/*}
    path=${path:-/}
  done
}
resolve_node() (
  file=$1
  links=0
  while [ -L "$file" ]; do
    [ "$links" -lt 40 ] || exit 1
    links=$((links + 1))
    target=$(command -p readlink "$file") || exit 1
    case "$target" in /*) file=$target ;; *) file=${file%/*}/$target ;; esac
  done
  cd -P "${file%/*}/" && dir=$(pwd -P) || exit 1
  printf '%s/%s\n' "${dir%/}" "${file##*/}"
)
node_probe() (
  "$1" -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>22 || major===22 && minor>=15 ? 0 : 1)' &
  probe=$!
  (
    trap 'command kill "$timer"; wait "$timer"; exit' TERM
    command -p sleep 5 &
    timer=$!
    wait "$timer" && command kill -KILL "$probe"
  ) &
  watchdog=$!
  trap 'command kill -KILL "$probe"; exit 1' HUP INT TERM
  trap 'command kill "$watchdog"; wait "$watchdog"' 0
  wait "$probe"
) </dev/null >/dev/null 2>&1 3>&-
try_node() {
  case "$1" in /*) ;; *) return 1 ;; esac
  candidate=$1/node
  [ -f "$candidate" ] && [ -x "$candidate" ] || return 1
  resolved=$(resolve_node "$candidate") || return 1
  case "${resolved##*/}" in node|nodejs) ;; *) return 1 ;; esac
  for location in "$candidate" "$resolved"; do
    case "$location" in */shims/*|*/.volta/bin/*|*/fnm[_]multishells/*) return 1 ;; esac
    safe_mode "$location" "$2" || return 1
    [ "$candidate" != "$resolved" ] || break
  done
  node_probe "$candidate" || return 1
  node=$candidate
}
version_nodes() {
  [ -d "$1" ] || return 1
  versions=$(
    for dir in "$1"/*; do
      [ -d "$dir/$2" ] || continue
      version=${dir##*/}
      printf '%s %s\n' "${version#v}" "$version"
    done | LC_ALL=C command -p sort -t. -k1,1nr -k2,2nr -k3,3nr
  )
  while IFS=' ' read -r number version; do
    [ -n "$version" ] && try_node "$1/$version/$2" && return 0
  done <<VERSIONS
$versions
VERSIONS
  return 1
}
find_node() {
  node=
  node_uid=$(command -p id -u) || return 1
  for dir in /opt/homebrew/bin /usr/local/bin /home/linuxbrew/.linuxbrew/bin /opt/local/bin /usr/bin /bin /snap/node/current/bin "$HOME/.nix-profile/bin" /run/current-system/sw/bin; do
    try_node "$dir" && return 0
  done
  version_nodes "$HOME/.volta/tools/image/node" bin && return 0
  for root in "$HOME/.local/share/fnm" "$HOME/Library/Application Support/fnm" "$HOME/.fnm"; do
    version_nodes "$root/node-versions" installation/bin && return 0
  done
  version_nodes "$HOME/.local/share/mise/installs/node" bin && return 0
  version_nodes "$HOME/.asdf/installs/nodejs" bin && return 0
  version_nodes "$HOME/.nvm/versions/node" bin && return 0
  version_nodes "$HOME/.nodenv/versions" bin && return 0
  remaining=${1-$PATH}:
  while [ -n "$remaining" ]; do
    try_node "${remaining%%:*}" hint && return 0
    remaining=${remaining#*:}
  done
  return 1
}
END
}

updating=
npm_script=$HOME/.local/share/syncky-agent/node_modules/@syncky/agent/dist/syncky-agent.mjs
log_setup='log=$SYNCKY_AGENT_HOME/receive.stderr.log; [ ! -f "$log" ] || [ "$(wc -c <"$log")" -le 1048576 ] || : >"$log"'
npm_search() {
  node_search
  printf '%s\n' "$log_setup" 'if ! find_node; then' '  echo "No compatible Node.js found" >>"$log"' "$1" 'fi' 'export PATH="${node%/*}:$PATH"'
}

save_path() {
  rest=$1:
  saved_path= separator=
  while [ -n "$rest" ]; do
    entry=${rest%%:*}
    rest=${rest#*:}
    case "$entry/" in
      */fnm_multishells/*)
        entry=$(CDPATH= cd -P "$entry" && pwd -P) || continue
        case "$entry/" in */fnm_multishells/*|*:*) continue ;; esac ;;
    esac
    saved_path=$saved_path$separator$entry
    separator=:
  done
  saved_path=${saved_path:-/usr/bin:/bin}
  path_line="export PATH=$(quote "$saved_path")"
}

write_launcher() {
  generated=$(
    if [ "$updating" = yes ]; then
      sed '/^export PATH=/,$d' "$launcher" || exit 1
    else
      generate_header
    fi
    printf '%s\n[ -n "$HOME" ] || export HOME=%s\n' "$path_line" "$(quote "$HOME")"
    generate_script "$@" && printf .
  ) || return 1
  if [ -f "$launcher" ]; then
    current=$(cat "$launcher" && printf .) || return 1
    [ "$generated" != "$current" ] || return 0
  fi
  (
    tmp=$(command -p mktemp "$launcher.XXXXXX") || exit 1
    trap 'rm -f "$tmp"' 0
    trap 'exit 1' HUP INT TERM
    printf '%s' "${generated%.}" >"$tmp" && chmod 700 "$tmp" || exit 1
    [ "$updating" != yes ] || [ -f "$launcher" ] || exit 0
    command -p mv -f "$tmp" "$launcher"
  ) || return 1
  replaced=yes
}

refresh_launcher() {
  [ -f "$launcher" ] && owns_launcher || return 0
  command_line=$(grep -F " $(quote "$npm_script") --home \"\$SYNCKY_AGENT_HOME\" receive " "$launcher") || return 0
  prefix=${command_line%%" $(quote "$npm_script") --home "*}
  case "$prefix" in
    "exec "?*|*'"$@" '?*) ;;
    *) return 0 ;;
  esac
  update_launcher "" "$npm_script"
}

update_launcher() {
  updating=yes
  path_line=$(sed -n '/^export PATH=/{p;q;}' "$launcher")
  [ -n "$path_line" ] || return 0
  saved=${path_line#"export PATH='"}
  saved_path="$(printf '%s' "${saved%\'}" | sed "s/'\\\\''/'/g")"
  case "$path_line" in */fnm_multishells/*) save_path "$saved_path" ;; esac
  node_dir=${node%/*}
  [ "$mode" != refresh ] || node_dir=$RECEIVER_NODE_DIR
  if [ -n "$node_dir" ]; then
    case ":$saved_path:" in
      *":$node_dir:"*) ;;
      *) path_line="export PATH=$(quote "$saved_path:$node_dir")" ;;
    esac
  fi
  write_launcher "$@"
}
