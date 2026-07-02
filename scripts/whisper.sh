#!/usr/bin/env bash
# Manage a local Speaches (faster-whisper) server — an OpenAI-compatible
# transcription server, so the bot can transcribe calls locally with no API cost.
#
#   ./scripts/whisper.sh start    # run/replace the speaches container (GPU)
#   ./scripts/whisper.sh status   # daemon + container + health
#   ./scripts/whisper.sh logs     # follow logs (watch the first model download)
#   ./scripts/whisper.sh stop     # remove the container
#
# Uses sudo for docker (user isn't in the 'docker' group). Listens on :8000.
#
# GPU: runs the CUDA image with --gpus all (~2.5s -> ~0.3s STT vs CPU). Needs the
# NVIDIA Container Toolkit on the host so Docker can pass the GPU through:
#   sudo apt-get install -y nvidia-container-toolkit
#   sudo nvidia-ctk runtime configure --runtime=docker && (restart dockerd)
# To fall back to CPU: SPEACHES_IMAGE=ghcr.io/speaches-ai/speaches:latest-cpu SPEACHES_GPU=0 ./scripts/whisper.sh start

set -euo pipefail
DOCKER="sudo docker"
NAME="speaches"
IMAGE="${SPEACHES_IMAGE:-ghcr.io/speaches-ai/speaches:latest-cuda}"
GPU_FLAG=$([ "${SPEACHES_GPU:-1}" = "1" ] && echo "--gpus all" || echo "")
MODEL="${TRANSCRIBE_MODEL:-Systran/faster-whisper-small.en}"

cmd="${1:-status}"

case "$cmd" in
  start)
    if ! sudo docker info >/dev/null 2>&1; then
      echo "Docker daemon isn't running. Start it first: ./scripts/asterisk.sh daemon" >&2
      exit 1
    fi
    $DOCKER rm -f "$NAME" >/dev/null 2>&1 || true
    echo "Starting $NAME ${GPU_FLAG:+(GPU)} on :8000 — first run pulls the image..."
    $DOCKER run -d --name "$NAME" \
      $GPU_FLAG \
      --publish 8000:8000 \
      --volume hf-hub-cache:/home/ubuntu/.cache/huggingface/hub \
      --restart unless-stopped \
      "$IMAGE"
    echo "Waiting for the server to come up..."
    for i in $(seq 1 30); do
      sleep 1
      if curl -sf -m 2 http://127.0.0.1:8000/v1/models >/dev/null 2>&1; then
        echo "Speaches is up at http://127.0.0.1:8000"
        "$0" model "$MODEL"
        exit 0
      fi
    done
    echo "Server didn't respond in time; check: ./scripts/whisper.sh logs" >&2
    exit 1
    ;;

  model)
    m="${2:-$MODEL}"
    if curl -sf -m 5 "http://127.0.0.1:8000/v1/models/$m" >/dev/null 2>&1; then
      echo "Model already installed: $m"
    else
      echo "Downloading model $m (one-time, ~140MB for base)..."
      curl -sS -m 280 -X POST "http://127.0.0.1:8000/v1/models/$m" && echo
    fi
    ;;

  stop)
    $DOCKER rm -f "$NAME"
    ;;

  logs)
    $DOCKER logs -f --tail 50 "$NAME"
    ;;

  status)
    echo "Daemon: $(sudo docker info >/dev/null 2>&1 && echo running || echo DOWN)"
    $DOCKER ps --filter "name=$NAME" 2>/dev/null || true
    echo -n "Health: "; curl -sf -m 3 http://127.0.0.1:8000/v1/models >/dev/null 2>&1 && echo "reachable on :8000" || echo "not reachable"
    ;;

  *)
    echo "Usage: $0 start | status | logs | stop | model [id]" >&2
    exit 1
    ;;
esac
