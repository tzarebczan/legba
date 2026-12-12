#!/usr/bin/env bash
# Linux Docker bridge, no published ports, disposable browser containers.
set -euo pipefail
cd "$(dirname "$0")/.."

kernel=legba-bench-kernel:b34de23
browserless=ghcr.io/browserless/chromium@sha256:c6b12b56731ace76f35de778ca93b12a1fb9c2ad0925f2b14e8423c056a9b62c
docker image inspect "$kernel" "$browserless" >/dev/null
network="legba-$(openssl rand -hex 8)"
token="$(openssl rand -hex 32)"
containers=()
cleanup() {
  for id in "${containers[@]}"; do docker rm -f "$id" >/dev/null || true; done
  docker network rm "$network" >/dev/null || true
}
docker network create --internal "$network" >/dev/null
trap cleanup EXIT
start_container() {
  local id
  id="$(docker run --detach --rm --network "$network" --shm-size=1g --memory=3g "$@")"
  containers+=("$id")
}
address() {
  docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"
}
start_container "$kernel"
start_container -e TIMEOUT=180000 -e TOKEN="$token" "$browserless"
if [[ ${WORKFLOW:-documents} == orders ]]; then
  program="import {exampleSite} from '/opt/platform/example-site.mjs'; console.log((await exampleSite(0, '0.0.0.0')).origin)"
else
  program="import {workload} from '/opt/bench/fixture.mjs'; console.log((await workload('0.0.0.0')).url)"
fi
start_container --user kernel --entrypoint node \
  -v "$PWD/bench/fixture.mjs:/opt/bench/fixture.mjs:ro" \
  -v "$PWD/platform/example-site.mjs:/opt/platform/example-site.mjs:ro" \
  -v "$PWD/test/site.mjs:/opt/test/site.mjs:ro" \
  "$kernel" --input-type=module -e "$program"

kernel_host="$(address "${containers[0]}")"
browserless_host="$(address "${containers[1]}")"
fixture_host="$(address "${containers[2]}")"
for _ in {1..60}; do
  port="$(docker logs "${containers[2]}" | sed -n 's|^http://0.0.0.0:\([0-9]*\)$|\1|p')"
  if [[ -n "$port" ]] &&
    curl --noproxy '*' -fs --max-time 2 "http://$kernel_host:9222/json/version" >/dev/null &&
    curl --noproxy '*' -s --max-time 2 "http://$browserless_host:3000/" >/dev/null; then
    export BENCH_FIXTURE="http://$fixture_host:$port" KERNEL_CDP="http://$kernel_host:9222"
    export BROWSERLESS_CDP="ws://$browserless_host:3000/chromium?token=$token"
    unset BROWSERBASE_CDP
    exec_status=0
    node bench/providers.mjs || exec_status=$?
    exit "$exec_status"
  fi
  sleep 1
done
echo "Containers did not become ready." >&2
exit 1
