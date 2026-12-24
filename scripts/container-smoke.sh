#!/usr/bin/env bash
# Runs IMAGE in fake-GitHub mode with a mounted data directory and checks readiness, the reported
# version, an authenticated API call, a manual dispatch, the MCP endpoint, and that the database
# lands on the mount. Run by with-postgres.sh, it imports that database into that Postgres and goes on there, and
# two-copies.ts, which needs Bun, updates, kills and cuts off two copies behind a proxy meanwhile.
set -euo pipefail
image="$1"
version="$2"
token=smoke-operator-token-0123456789
data="$(mktemp -d)"
chmod 777 "$data"
name="pipeline-smoke-$$"
database=()
if [[ -n "${CONTAINER_DATABASE_URL:-}" ]]; then
  printf '%s\n' "$CONTAINER_DATABASE_URL" > "$data/database-url"
  database=(-e DATABASE_URL_FILE=/data/database-url)
fi
scenarios=(update kill outage)
cleanup() {
  status=$?
  wait # The scenarios take down what they started.
  if (( status != 0 )); then docker logs "$name" 2>&1 | tail -50 || true; fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
pids=()
if (( ${#database[@]} )); then
  for scenario in "${scenarios[@]}"; do
    scripts/with-postgres.sh bun scripts/two-copies.ts "$image" "$scenario" >"$data/$scenario.log" 2>&1 &
    pids+=($!)
  done
fi
start() {
  docker run -d --name "$name" -p 127.0.0.1:18080:8080 -v "$data:/data" \
    -e FAKE_GITHUB=1 -e OPERATOR_TOKEN="$token" -e COOKIE_SECURE=false "$@" "$image" >/dev/null
  for _ in $(seq 30); do curl -fsS http://127.0.0.1:18080/readyz >/dev/null 2>&1 && break; sleep 1; done
}
start
ready="$(curl -fsS http://127.0.0.1:18080/readyz)"
echo "$ready"
[[ "$(jq -r .version <<<"$ready")" == "$version" ]] || { echo "Expected version $version" >&2; exit 1; }
api=(curl -fsS -H "Authorization: Bearer $token" -H "Content-Type: application/json")
"${api[@]}" -d '{"name":"Smoke","repository":"example-org/api","workflow":"nightly.yml","ref":"main","cron":"0 3 * * *","timezone":"UTC"}' \
  http://127.0.0.1:18080/api/schedules | jq -r .schedule.id > "$data/schedule-id"
test -s "$data/scheduler.sqlite"
if (( ${#database[@]} )); then
  docker stop "$name" >/dev/null
  docker rm "$name" >/dev/null
  docker run --rm -v "$data:/data" "${database[@]}" "$image" bun src/import-sqlite.ts /data/scheduler.sqlite
  rm "$data"/scheduler.sqlite*
  start "${database[@]}"
fi
state="$("${api[@]}" -X POST "http://127.0.0.1:18080/api/schedules/$(cat "$data/schedule-id")/trigger" | jq -r .occurrence.latestAttempt.dispatch.state)"
[[ "$state" == accepted ]] || { echo "Manual dispatch was $state" >&2; exit 1; }
# The tool inventory is owned by test/mcp.test.ts; here the image only has to serve it.
tools="$("${api[@]}" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  http://127.0.0.1:18080/mcp | sed -n 's/^data: //p' | jq -r '.result.tools[].name')"
grep -qx create_schedule <<<"$tools" || { echo "MCP listed: $tools" >&2; exit 1; }
if (( ${#database[@]} )); then
  test ! -e "$data/scheduler.sqlite"
  failed=()
  for i in "${!scenarios[@]}"; do
    wait "${pids[$i]}" || failed+=("${scenarios[$i]}")
    cat "$data/${scenarios[$i]}.log"
  done
  (( ! ${#failed[@]} )) || { echo "Two copies failed: ${failed[*]}" >&2; exit 1; }
fi
echo "Smoke test passed for $image ($version)"
