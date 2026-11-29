#!/usr/bin/env bash
# Fork-only diagnosis for #20: why the 200-turn request-count test reads more
# turn texts with the patch. Run in a tree's root: bash diag.sh <variant>.
#   main, patch       - the tree as it is
#   no-read           - patch without the refusals read on show
#   no-stream         - patch without adding streamed refusals
#   no-prop           - patch without passing refusals to the conversation
#   no-render         - patch without the refusal rows in the conversation
# Prints each variant's diff, 5 counted runs, then one run that logs every
# /api/v0/turns request after the scroll (the counted window) and before it.
set -euo pipefail
v="$1"
case "$v" in
  main | patch) ;;
  no-read) sed -i 's/if (selectedSessionId === null || !dataSource.getRefusals) return;/return;/' src/App.tsx ;;
  no-stream) sed -i '/const refused = refusalOf(event);/d; /if (refused) setRefusalsBySession/d' src/App.tsx ;;
  no-prop) sed -i '/refusals={refusalsBySession\[sessionView.id\]}/d' src/App.tsx ;;
  no-render) sed -i '/{refusedAt.get(-1)?.map(refusedRow)}/d; /{refusedAt.get(ti)?.map(refusedRow)}/d' src/components/ConvoColumn.tsx ;;
  *) echo "unknown variant $v"; exit 2 ;;
esac
git log -1 --format='tree: %H %s'
git diff --stat
git diff -U0 -- src/App.tsx src/components/ConvoColumn.tsx | grep '^[-+][^-+]' || true

T=src/__tests__/start.test.tsx
NAME='200-turn session'
fails=0
for i in 1 2 3 4 5; do
  if npx vitest run "$T" -t "$NAME" > run.log 2>&1; then echo "$v run $i: pass"; else
    fails=$((fails + 1))
    echo "$v run $i: FAIL $(sed -E 's/\x1b\[[0-9;]*m//g' run.log | grep -m1 'AssertionError' || true)"
  fi
done
echo "$v: $fails of 5 failed"

# The same test, logging what it asked for.
sed -i 's|^    const before = { lists: lists(), texts: texts() };|&\n    const beforeN = svc.reqs.length;\n    console.log("OPENREQS " + JSON.stringify(svc.reqs.map((q, i) => i + " " + q.method + " " + q.path + (q.query ? "?" + q.query : ""))));|' "$T"
sed -i 's|^    expect({ lists: lists() - before.lists, texts: texts() - before.texts }).toEqual(CALLS.poll);|    console.log("POLLREQS " + JSON.stringify(svc.reqs.slice(beforeN).map((q, i) => (beforeN + i) + " " + q.method + " " + q.path + (q.query ? "?" + q.query : ""))));\n&|' "$T"
grep -c 'OPENREQS\|POLLREQS' "$T"
npx vitest run "$T" -t "$NAME" > logged.log 2>&1 || true
sed -E 's/\x1b\[[0-9;]*m//g' logged.log | grep -E '^(OPENREQS|POLLREQS) ' | while read -r tag json; do
  echo "== $tag"
  node -e 'for (const l of JSON.parse(process.argv[1])) console.log(l)' "$json"
done
