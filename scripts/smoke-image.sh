#!/usr/bin/env bash
# Start a container image and check that it is a working Aulite of the expected version.
# Usage: scripts/smoke-image.sh <image> <version> [platform]
set -euo pipefail

image="${1:?image}"
version="${2:?version}"
platform="${3:-linux/amd64}"
name="aulite-smoke-${platform##*/}-$$"

trap 'docker rm --force --volumes "${name}" >/dev/null 2>&1 || true' EXIT
fail() { echo "FAILED (${platform}): $1" >&2; docker logs "${name}" >&2 || true; exit 1; }

docker run --detach --name "${name}" --platform "${platform}" --env ANTHROPIC_API_KEY=unused "${image}" >/dev/null

health=""
for _ in $(seq 60); do
  health="$(docker exec "${name}" node -e "fetch('http://localhost:3000/health').then(r=>r.text()).then(t=>console.log(t),()=>process.exit(1))" 2>/dev/null)" && break
  sleep 1
done
[[ "${health}" == *'"status":"ok"'* ]] || fail "/health did not answer"
[[ "${health}" == *"\"version\":\"${version}\""* ]] || fail "expected version ${version}, got: ${health}"
[[ "${health}" == *'"status":"verified"'* ]] || fail "the rule content is not the signed pack"

docker exec "${name}" aulite verify >/dev/null || fail "aulite verify"
docker exec "${name}" test -s /app/data/aulite-audit.db || fail "the audit log is not in the volume"
docker exec "${name}" node -e "fetch('http://localhost:3000/').then(async r=>process.exit((await r.text()).includes('<div id=\"root\">')?0:1))" || fail "no dashboard"
if docker exec "${name}" sh -c 'find /app -name "*.pem" -not -path "*/node_modules/*" | grep -q .'; then fail "the image contains a key"; fi

echo "OK ${image} ${version} on ${platform}: $(docker exec "${name}" uname -m)"
