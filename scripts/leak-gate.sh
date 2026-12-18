#!/usr/bin/env bash
# Leak gate: fails when repository content or commit metadata contains a denied term.
#
# The deny list is never stored in the repository. It comes from, in this order:
#   1. env LEAK_DENYLIST  (newline- or comma-separated terms; CI passes secrets.LEAK_DENYLIST)
#   2. the gitignored file .leak-denylist (plain text, one term per line; blank lines and # comments ignored)
# If neither yields at least one term the gate fails closed (exit 2).
#
# Terms match case-insensitively as whole words. The project's own repository URL and no-reply commit
# e-mail addresses are allowed (stripped before matching).
#
# Usage:
#   scripts/leak-gate.sh                    scan every tracked file (and file names)
#   scripts/leak-gate.sh --staged           scan staged content only (pre-commit)
#   scripts/leak-gate.sh --range A..B       also scan commit messages, author and committer names and e-mails in A..B
# Exit codes: 0 ok, 1 denied term found, 2 setup error (no deny list, bad arguments).
set -u
cd "$(dirname "$0")/.." || exit 2

mode=files
range=
while [ $# -gt 0 ]; do
  case "$1" in
    --staged) mode=staged ;;
    --range) shift; range=${1:-}; [ -n "$range" ] || { echo "leak-gate: --range needs a value" >&2; exit 2; } ;;
    *) echo "leak-gate: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done

raw=
if [ -n "${LEAK_DENYLIST:-}" ]; then
  raw=$(printf '%s\n' "$LEAK_DENYLIST" | tr ',' '\n')
elif [ -f .leak-denylist ]; then
  raw=$(cat .leak-denylist)
fi

terms=()
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  case "$line" in ''|'#'*) continue ;; esac
  # trim surrounding whitespace
  line=${line#"${line%%[![:space:]]*}"}
  line=${line%"${line##*[![:space:]]}"}
  [ -n "$line" ] && terms+=("$line")
done <<< "$raw"

if [ "${#terms[@]}" -eq 0 ]; then
  echo "leak-gate: no deny list. Set env LEAK_DENYLIST (newline- or comma-separated) or create the gitignored .leak-denylist (one term per line). Failing closed." >&2
  exit 2
fi

hits=0

strip_allowed() {
  sed -e 's#github\.com/e9001/openclaw-orchestrator##g' -e 's#e9001-[A-Za-z0-9-]*\[bot\]##g' -e 's#[][A-Za-z0-9._+-]*@users\.noreply\.github\.com##g'
}

# scan_text <label> <text>: report label and line numbers only, never the matched term.
scan_text() {
  local label=$1 text=$2 t n
  for t in "${terms[@]}"; do
    if printf '%s\n' "$text" | grep -qiwF -e "$t"; then
      n=$(printf '%s\n' "$text" | grep -niwF -e "$t" | cut -d: -f1 | head -3 | tr '\n' ' ')
      echo "leak-gate: denied term in $label (line $n)"
      hits=$((hits + 1))
    fi
  done
}

skip() {
  case "$1" in LICENSE|scripts/leak-gate.sh|.github/CODEOWNERS|.leak-denylist) return 0 ;; esac
  return 1
}

if [ "$mode" = staged ]; then
  files=$(git diff --cached --name-only --diff-filter=ACMR)
else
  files=$(git ls-files)
fi

nfiles=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  nfiles=$((nfiles + 1))
  skip "$f" && continue
  scan_text "file name $f" "$f"
  if [ "$mode" = staged ]; then
    content=$(git show ":$f" 2>/dev/null | strip_allowed)
  else
    [ -f "$f" ] || continue
    content=$(strip_allowed < "$f")
  fi
  scan_text "$f" "$content"
done <<< "$files"

if [ -n "$range" ]; then
  commits=$(git rev-list "$range" 2>/dev/null) || { echo "leak-gate: bad range $range" >&2; exit 2; }
  ncommits=0
  for c in $commits; do
    ncommits=$((ncommits + 1))
    # The repo owner's handle is public already; it is allowed as the exact author/committer name only.
    an=$(git log -1 --format='%an' "$c"); [ "$an" = "e9001" ] && an=
    cn=$(git log -1 --format='%cn' "$c"); [ "$cn" = "e9001" ] && cn=
    meta=$(git log -1 --format="${an//%/%%} <%ae>%n${cn//%/%%} <%ce>%n%B" "$c" | strip_allowed)
    scan_text "commit ${c:0:10} (message, author or committer)" "$meta"
  done
fi

if [ "$hits" -gt 0 ]; then echo "leak-gate: FAILED ($hits hit(s))"; exit 1; fi
echo "leak-gate: ok (${#terms[@]} terms, $nfiles files${range:+, $ncommits commits})"
