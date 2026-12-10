#!/usr/bin/env bash
# filename: examples/nvidia-nim-free/smoke-test.sh
#
# Minimal non-streaming check for the NVIDIA NIM Chat Completions endpoint.
# Requires: curl, jq, and NVIDIA_API_KEY. Never prints the API key.

set -Eeuo pipefail

: "${NVIDIA_API_KEY:?Set NVIDIA_API_KEY before running this script}"

readonly BASE_URL="${NVIDIA_BASE_URL:-https://integrate.api.nvidia.com/v1}"
readonly MODEL="${NVIDIA_MODEL:-nvidia/nemotron-3.5-super-vl-120b-a12b}"
readonly ENDPOINT="${BASE_URL%/}/chat/completions"

command -v curl >/dev/null 2>&1 || {
  printf 'Missing dependency: curl\n' >&2
  exit 2
}
command -v jq >/dev/null 2>&1 || {
  printf 'Missing dependency: jq\n' >&2
  exit 2
}

tmp_response="$(mktemp)"
trap 'rm -f "$tmp_response"' EXIT

payload="$(jq -cn --arg model "$MODEL" '{
  model: $model,
  messages: [{role: "user", content: "Reply with exactly: NVIDIA NIM ready."}],
  max_tokens: 64,
  stream: false
}')"

http_status="$(
  curl --silent --show-error \
    --connect-timeout 10 \
    --max-time 120 \
    --output "$tmp_response" \
    --write-out '%{http_code}' \
    --request POST "$ENDPOINT" \
    --header "Authorization: Bearer ${NVIDIA_API_KEY}" \
    --header 'Content-Type: application/json' \
    --header 'Accept: application/json' \
    --data-binary "$payload"
)"

if [[ ! "$http_status" =~ ^2[0-9][0-9]$ ]]; then
  printf 'NVIDIA NIM request failed (HTTP %s):\n' "$http_status" >&2
  jq -r '.detail // .message // .error.message // .' "$tmp_response" 2>/dev/null \
    || cat "$tmp_response" >&2
  exit 1
fi

content="$(jq -r '.choices[0].message.content // empty' "$tmp_response")"
if [[ -z "$content" ]]; then
  printf 'NVIDIA NIM returned HTTP %s but no assistant text. Raw response:\n' "$http_status" >&2
  jq . "$tmp_response" >&2
  exit 1
fi

printf 'NVIDIA NIM smoke test passed\n'
printf 'Model: %s\nHTTP: %s\nResponse: %s\n' "$MODEL" "$http_status" "$content"
