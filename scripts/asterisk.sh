#!/usr/bin/env bash
# Manage the Asterisk container without docker-compose (the compose plugin isn't
# installed) and without systemd (start dockerd manually).
#
# Usage:
#   ./scripts/asterisk.sh daemon   # start the Docker daemon (dockerd) if needed
#   ./scripts/asterisk.sh start    # run/replace the asterisk-bridge container
#   ./scripts/asterisk.sh reg      # show PJSIP trunk registrations
#   ./scripts/asterisk.sh siplog   # turn on SIP logging, then tail logs
#   ./scripts/asterisk.sh logs     # follow container logs
#   ./scripts/asterisk.sh cli      # interactive Asterisk CLI
#   ./scripts/asterisk.sh stop     # remove the container
#   ./scripts/asterisk.sh status   # daemon + container status
#
# All docker calls use sudo because the user isn't in the 'docker' group yet.
# (To drop sudo later: `sudo usermod -aG docker $USER` then restart your shell.)

set -euo pipefail

DOCKER="sudo docker"
NAME="asterisk-bridge"
IMAGE="andrius/asterisk:20"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cmd="${1:-status}"

case "$cmd" in
  daemon)
    if sudo docker info >/dev/null 2>&1; then
      echo "Docker daemon already running."
    else
      echo "Starting dockerd in the background (log: /tmp/dockerd.log)..."
      sudo nohup dockerd >/tmp/dockerd.log 2>&1 &
      for i in $(seq 1 15); do
        sleep 1
        if sudo docker info >/dev/null 2>&1; then echo "Docker daemon is up."; exit 0; fi
      done
      echo "dockerd did not come up in time. Last log lines:" >&2
      tail -n 30 /tmp/dockerd.log >&2
      echo >&2
      echo "If you see iptables/nftables errors, try:" >&2
      echo "  sudo update-alternatives --set iptables /usr/sbin/iptables-legacy" >&2
      echo "  sudo update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy" >&2
      echo "then re-run: ./scripts/asterisk.sh daemon" >&2
      exit 1
    fi
    ;;

  start)
    $DOCKER rm -f "$NAME" >/dev/null 2>&1 || true
    echo "Starting $NAME (host network, mounting ./asterisk configs)..."
    $DOCKER run -d --name "$NAME" \
      --network host \
      --restart unless-stopped \
      -v "$ROOT/asterisk/pjsip.conf:/etc/asterisk/pjsip.conf:ro" \
      -v "$ROOT/asterisk/extensions.conf:/etc/asterisk/extensions.conf:ro" \
      -v "$ROOT/asterisk/ari.conf:/etc/asterisk/ari.conf:ro" \
      -v "$ROOT/asterisk/http.conf:/etc/asterisk/http.conf:ro" \
      -v "$ROOT/data/recordings:/var/spool/asterisk/recording" \
      "$IMAGE"
    echo "Waiting for Asterisk to boot..."
    sleep 6
    $DOCKER exec "$NAME" asterisk -rx 'core show version' || true
    echo "Tip: ./scripts/asterisk.sh reg   to check trunk registration."
    ;;

  reg)
    $DOCKER exec "$NAME" asterisk -rx 'pjsip show registrations'
    ;;

  siplog)
    $DOCKER exec "$NAME" asterisk -rx 'pjsip set logger on'
    $DOCKER exec "$NAME" asterisk -rx 'rtp set debug on'
    $DOCKER exec "$NAME" asterisk -rx 'core set verbose 3'
    echo "SIP + RTP logging enabled. Following logs (Ctrl-C to stop)..."
    $DOCKER logs -f --tail 0 "$NAME"
    ;;

  logs)
    $DOCKER logs -f --tail 50 "$NAME"
    ;;

  cli)
    $DOCKER exec -it "$NAME" asterisk -rvvv
    ;;

  ensure)
    if $DOCKER ps -q -f "name=$NAME" -f "status=running" | grep -q .; then
      echo "$NAME already running."
    else
      "$0" start
    fi
    ;;

  reload)
    echo "Reloading Asterisk (full restart — re-reads the mounted configs)..."
    $DOCKER restart "$NAME" >/dev/null
    echo "Waiting for PJSIP to load (this image takes ~60-90s to boot 336 modules)..."
    for i in $(seq 1 100); do
      sleep 1
      $DOCKER exec "$NAME" asterisk -rx 'pjsip show registrations' 2>/dev/null && break
    done
    ;;

  confreload)
    # Apply dialplan (extensions.conf) edits without restarting. We deliberately
    # do NOT 'pjsip reload' here: in this setup it can stall while re-evaluating
    # the TLS trunk, and an interrupted pjsip reload corrupts the endpoint
    # ("Allocation failed"). For pjsip.conf / trunk changes use '$0 reload'.
    # 'timeout' goes inside sudo so it can actually kill a stalled exec.
    if $DOCKER ps -q -f "name=$NAME" -f "status=running" | grep -q .; then
      echo "Reloading Asterisk dialplan..."
      sudo timeout 12 docker exec "$NAME" asterisk -rx 'dialplan reload' >/dev/null || echo "  (dialplan reload skipped/timed out)"
      echo "Dialplan reloaded. (pjsip/trunk changes need a full '$0 reload'.)"
    fi
    ;;

  stop)
    $DOCKER rm -f "$NAME"
    ;;

  status)
    echo "Daemon: $(sudo docker info >/dev/null 2>&1 && echo running || echo DOWN)"
    $DOCKER ps --filter "name=$NAME" 2>/dev/null || true
    ;;

  *)
    echo "Unknown command: $cmd" >&2
    echo "Use: daemon | ensure | start | reload | confreload | reg | siplog | logs | cli | stop | status" >&2
    exit 1
    ;;
esac
