#!/usr/bin/env bash
# One command to bring up the whole stack: Docker daemon -> Asterisk (registered)
# -> the bot. Ctrl-C stops the bot; Asterisk keeps running in the background.
#
#   ./start.sh
#
# After changing asterisk/*.conf, you don't need to restart the bot — just run
#   ./scripts/asterisk.sh reload
# in another terminal. After changing src/*.js, Ctrl-C here and re-run ./start.sh.

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/node/bin:$PATH"

# Authenticate sudo once up front so the Docker steps below don't each prompt
# (and a prompt is never hidden behind a redirect mid-script).
echo "==> [0/3] sudo (needed for Docker)"
sudo -v || true

echo "==> [1/3] Docker daemon"
"$ROOT/scripts/asterisk.sh" daemon

echo "==> [2/3] Asterisk"
"$ROOT/scripts/asterisk.sh" ensure
echo "    applying config:"
"$ROOT/scripts/asterisk.sh" confreload
echo "    trunk registration:"
"$ROOT/scripts/asterisk.sh" reg || true

echo "==> [3/3] Bot (Ctrl-C to stop)"
cd "$ROOT"
exec npm start
