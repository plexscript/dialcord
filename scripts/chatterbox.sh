#!/usr/bin/env bash
# Manage a local Chatterbox TTS server (devnen/Chatterbox-TTS-Server) — an
# OpenAI-compatible /v1/audio/speech endpoint — so the voice agent can speak
# locally on the NVIDIA GPU with no API cost.
#
#   ./scripts/chatterbox.sh setup    # one-time: clone + venv + install (CUDA 12.1)
#   ./scripts/chatterbox.sh start    # run the server in the background (:8004)
#   ./scripts/chatterbox.sh status   # process + health
#   ./scripts/chatterbox.sh logs     # follow logs (watch the first model download)
#   ./scripts/chatterbox.sh voices   # list available predefined voices
#   ./scripts/chatterbox.sh stop     # stop the server
#
# Native install (no Docker) so it uses the GPU directly. Needs python3.10 — the
# only version with prebuilt wheels for Chatterbox's deps. The server's port is
# set in <dir>/config.yaml (server.port, default 8004); keep PORT below in sync.

set -euo pipefail

DIR="${CHATTERBOX_DIR:-$HOME/Chatterbox-TTS-Server}"
REPO="https://github.com/devnen/Chatterbox-TTS-Server.git"
PORT="${CHATTERBOX_PORT:-8004}"
PY="${CHATTERBOX_PYTHON:-python3.10}"
# requirements-nvidia.txt = CUDA 12.1 (RTX 20/30/40, incl. the RTX 4080 here).
# Use requirements-nvidia-cu128.txt for RTX 50-series, or requirements.txt for CPU.
REQ="${CHATTERBOX_REQUIREMENTS:-requirements-nvidia.txt}"
PID="$DIR/server.pid"
LOG="$DIR/server.log"
BASE="http://127.0.0.1:$PORT"

cmd="${1:-status}"

is_running() { [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; }

case "$cmd" in
  setup)
    command -v "$PY" >/dev/null || { echo "$PY not found — Chatterbox needs Python 3.10." >&2; exit 1; }
    if [ ! -d "$DIR/.git" ]; then
      echo "Cloning Chatterbox-TTS-Server into $DIR ..."
      git clone --depth 1 "$REPO" "$DIR"
    else
      echo "Repo already present at $DIR (skipping clone)."
    fi
    cd "$DIR"
    # Recreate the venv if it lacks pip (an interrupted/--without-pip venv would
    # otherwise make every pip install silently no-op). Use venv/bin/pip directly.
    if [ ! -x venv/bin/pip ]; then
      echo "Creating a fresh venv (with pip)..."
      rm -rf venv
      "$PY" -m venv venv
      [ -x venv/bin/pip ] || { echo "venv has no pip — install the '${PY}-venv' apt package, then re-run." >&2; exit 1; }
    fi
    ./venv/bin/pip install --upgrade pip
    echo "Installing GPU deps from $REQ (large — torch + CUDA, several GB)..."
    ./venv/bin/pip install -r "$REQ"
    # chatterbox + its --no-deps siblings (per the requirements file's own notes).
    ./venv/bin/pip install --no-deps \
      "git+https://github.com/devnen/chatterbox-v2.git@master" \
      "s3tokenizer==0.3.0" "onnx==1.16.0"
    # onnx 1.16's generated pb2 needs protobuf>=3.20.2 ('builder'), but the
    # transitive resolve lands on 3.19.6 (descript-audiotools metadata). Pin it
    # up — 3.20.3 has builder and works with onnx + descript at runtime.
    ./venv/bin/pip install --no-deps "protobuf==3.20.3"
    echo "Setup complete. Start it with: ./scripts/chatterbox.sh start"
    ;;

  start)
    [ -d "$DIR/venv" ] || { echo "Not set up yet. Run: ./scripts/chatterbox.sh setup" >&2; exit 1; }
    if is_running; then echo "Already running (pid $(cat "$PID")) on :$PORT"; exit 0; fi
    cd "$DIR"
    echo "Starting Chatterbox on :$PORT — the first run downloads the model, watch logs..."
    nohup ./venv/bin/python server.py >"$LOG" 2>&1 &
    echo $! >"$PID"
    for _ in $(seq 1 120); do
      sleep 1
      if curl -sf -m 2 "$BASE/docs" >/dev/null 2>&1; then
        echo "Chatterbox is up at $BASE  (OpenAI endpoint: $BASE/v1/audio/speech)"
        exit 0
      fi
      is_running || { echo "Server exited early — check: ./scripts/chatterbox.sh logs" >&2; rm -f "$PID"; exit 1; }
    done
    echo "Not responding yet (model may still be downloading). Watch: ./scripts/chatterbox.sh logs" >&2
    ;;

  stop)
    if is_running; then kill "$(cat "$PID")" && echo "Stopped."; else echo "Not running."; fi
    rm -f "$PID"
    ;;

  logs)
    [ -f "$LOG" ] && tail -f -n 50 "$LOG" || { echo "No log at $LOG yet." >&2; exit 1; }
    ;;

  status)
    if is_running; then echo "Process: running (pid $(cat "$PID"))"; else echo "Process: not running"; fi
    echo -n "Health: "; curl -sf -m 3 "$BASE/docs" >/dev/null 2>&1 && echo "reachable on :$PORT" || echo "not reachable"
    ;;

  voices)
    curl -sf -m 5 "$BASE/v1/audio/voices" || { echo "(server not reachable on :$PORT)" >&2; exit 1; }
    echo
    ;;

  *)
    echo "Usage: $0 setup | start | status | logs | voices | stop" >&2
    exit 1
    ;;
esac
