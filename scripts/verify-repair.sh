#!/usr/bin/env bash
set -euo pipefail
[[ "$FINGERPRINT" =~ ^[a-f0-9]{20}$ ]]
base=$(pwd)
image=node:24-bookworm
docker pull "$image"
image=$(docker image inspect --format '{{.Id}}' "$image")
common=(--rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges --workdir /repo --env HOME=/tmp --env CI=true --env WRANGLER_SEND_METRICS=false)
# 依存のインストールは既知のベース版だけで行い、生成コードの実行には秘密値もネットワークも渡さない。
docker run "${common[@]}" -v "$base:/repo" "$image" npm ci
testfile="tests/repair-$FINGERPRINT.test.ts"
for stage in test all; do
  dir="$RUNNER_TEMP/verify-$stage"
  git clone --quiet --local --no-hardlinks "$base" "$dir"
  (
    cd "$dir"
    node "$base/scripts/repair-agent.mjs" apply "$stage"
    cp wrangler.example.jsonc wrangler.jsonc
    cp -a --reflink=auto "$base/node_modules" .
  )
  isolated=(docker run "${common[@]}" --network none --pids-limit 512 --memory 5g -v "$dir:/repo" "$image")
  if [[ "$stage" == test ]]; then
    if "${isolated[@]}" node_modules/.bin/vitest run "$testfile" --reporter=json --outputFile=.repair-red.json; then
      echo '修正前から回帰テストが成功したため、PRを見送ります'
      exit 1
    fi
    # テストファイルの読込失敗や環境異常だけで赤になったケースは除く。
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));if(!r.testResults.some(s=>s.name.endsWith("/"+process.argv[2])&&s.assertionResults?.some(a=>a.status==="failed")))process.exit(1)' "$dir/.repair-red.json" "$testfile"
  else
    "${isolated[@]}" node --input-type=module -e "
      import assert from 'node:assert/strict'
      import {countMissingArticles} from './src/drill/missing-articles.ts'
      assert.equal(countMissingArticles(['A','B','C'], ['A','C','C','X']),1)
      assert.equal(countMissingArticles(['A','A','B'], []),2)
      assert.equal(countMissingArticles([], ['X']),0)
      assert.equal(countMissingArticles(['A'], ['A','A']),0)
      console.log('独立した4ケースで未配信件数が一致しました')
    "
    "${isolated[@]}" node_modules/.bin/vitest run "$testfile" --reporter=json --outputFile=.repair-green.json
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));if(!r.testResults.some(s=>s.name.endsWith("/"+process.argv[2])&&s.assertionResults?.some(a=>a.status==="passed")))process.exit(1)' "$dir/.repair-green.json" "$testfile"
    "${isolated[@]}" sh -ec 'npm test && npm run typecheck && npm run lint && npm run build'
  fi
done
