#!/usr/bin/env bash
# `changed.sh <base>`: whether what is checked out differs from <base> in anything the emulators
# could tell apart (review of #331): the caregiver's workspace, Capacitor in the lockfile, or the
# workflow that runs them. Says why, and `run=true` or `run=false` last.
#
# The page is built from core/ and ui/ too. They are left out: their own tests run on every PR, and
# main runs the emulators whatever changed.
set -euo pipefail
cd "$(dirname "$0")/../.."
base=$1

capacitor() {
  node -e '
    const { packages } = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    const its = Object.keys(packages).filter((p) => /(^|\/)node_modules\/@capacitor\//.test(p)).sort()
    if (its.length === 0) throw new Error("no Capacitor in the lockfile")
    console.log(its.map((p) => `${p} ${packages[p].version} ${packages[p].integrity}`).join("\n"))'
}

files=$(git diff --name-only "$base" HEAD -- caregiver .github/workflows/ci.yml)
was=$(git show "$base:package-lock.json" | capacitor)
is=$(git show HEAD:package-lock.json | capacitor)
[ -z "$files" ] || echo "$files"
[ "$was" = "$is" ] || echo "Capacitor moved in the lockfile"
if [ -n "$files" ] || [ "$was" != "$is" ]; then echo run=true; else echo run=false; fi
