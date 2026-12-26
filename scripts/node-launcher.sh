#!/bin/sh
# Select a working Node without changing dependencies or writing to stdout.
set -u
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root_dir=$(dirname -- "$script_dir")
mode=${1-}
if [ "$mode" = --hook ]; then
  shift
  case "${1-}" in */retentia-enforcement.mjs) set -- "$@" "$root_dir" ;; esac
fi
try_node() {
  candidate=$1
  [ -x "$candidate" ] || return 1
  if [ "$mode" = --hook ]; then
    "$candidate" -e 'if (+process.versions.node.split(".")[0] < 20) process.exit(1)' >/dev/null 2>&1 || return 1
  else
    "$candidate" -e 'try { if (+process.versions.node.split(".")[0] < 20) process.exit(1); const D = require("module").createRequire(process.argv[1])("better-sqlite3"); const db = new D(":memory:"); db.prepare("select 1").get(); db.close(); } catch { process.exit(1); }' "$root_dir/package.json" >/dev/null 2>&1 || return 1
  fi
  shift
  exec "$candidate" "$@"
}
# Prefer the current PATH, then check installed nvm versions in glob order.
path_node=$(command -v node 2>/dev/null || true)
if [ -n "$path_node" ]; then try_node "$path_node" "$@"; fi
if [ -d "${HOME}/.nvm/versions/node" ]; then
  for node_dir in "${HOME}"/.nvm/versions/node/v*; do
    [ -d "$node_dir" ] || continue
    try_node "$node_dir/bin/node" "$@"
  done
fi
try_node /usr/bin/node "$@"
if [ "$mode" = --hook ]; then
  printf '%s\n' 'Retentia: no working Node.js >= 20 found for the hook.' >&2
else
  printf '%s\n' 'Retentia: no working Node.js >= 20 with a compatible SQLite binding; reinstall or rebuild better-sqlite3 using a working Node runtime.' >&2
fi
exit 1
