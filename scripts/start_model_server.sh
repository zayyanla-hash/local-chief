#!/usr/bin/env bash
set -euo pipefail

MODELS_DIR="${HOME}/.models"
HOST="127.0.0.1"
PORT="8080"

if ! command -v llama-server >/dev/null 2>&1; then
  echo "Error: llama-server not found on PATH. Install llama.cpp via Homebrew: brew install llama.cpp" >&2
  exit 1
fi

resolve_model() {
  if [[ -n "${MODEL_PATH:-}" ]]; then
    if [[ -f "${MODEL_PATH}" ]]; then
      echo "${MODEL_PATH}"
      return 0
    fi
    echo "Error: MODEL_PATH is set to '${MODEL_PATH}', but the file does not exist." >&2
    return 1
  fi

  if [[ -d "${MODELS_DIR}" ]]; then
    local primary
    primary="$(find "${MODELS_DIR}" -maxdepth 2 -type f -iname '*Ternary-Bonsai-2.5-27B*.gguf' | sort | head -n 1 || true)"
    if [[ -n "${primary}" ]]; then
      echo "${primary}"
      return 0
    fi

    local fallback
    fallback="$(find "${MODELS_DIR}" -maxdepth 2 -type f -iname '*Ternary-Bonsai-2-9B*.gguf' | sort | head -n 1 || true)"
    if [[ -n "${fallback}" ]]; then
      echo "${fallback}"
      return 0
    fi
  fi

  return 1
}

if ! RESOLVED_MODEL="$(resolve_model)"; then
  cat >&2 <<EOF
Error: No Ternary Bonsai GGUF model found in ${MODELS_DIR}.

Download the primary model (~5.9 GB) or fallback (~2.0 GB) into ${MODELS_DIR}/:
  mkdir -p "${MODELS_DIR}"
  # Primary: prism-ml/Ternary-Bonsai-2.5-27B-GGUF
  huggingface-cli download prism-ml/Ternary-Bonsai-2.5-27B-GGUF --include "*Q4*" --local-dir "${MODELS_DIR}"
  # Or fallback: prism-ml/Ternary-Bonsai-2-9B-GGUF
  huggingface-cli download prism-ml/Ternary-Bonsai-2-9B-GGUF --include "*.gguf" --local-dir "${MODELS_DIR}"

Or set MODEL_PATH=/path/to/model.gguf and re-run this script.
EOF
  exit 1
fi

ALIAS="ternary-bonsai-2.5-27b"
if [[ "${RESOLVED_MODEL}" == *"2-9B"* || "${RESOLVED_MODEL}" == *"2-9b"* ]]; then
  ALIAS="ternary-bonsai-2-9b"
fi

echo "Starting llama-server on http://${HOST}:${PORT}/v1"
echo "Model: ${RESOLVED_MODEL} (alias: ${ALIAS})"

exec llama-server \
  -m "${RESOLVED_MODEL}" \
  --host "${HOST}" \
  --port "${PORT}" \
  -ngl 99 \
  -c 4096 \
  --temp 0.75 \
  --top-p 0.95 \
  --alias "${ALIAS}"
