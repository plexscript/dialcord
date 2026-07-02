#!/usr/bin/env bash
# Flip the trunk's media encryption and reload Asterisk.
#
#   ./scripts/set-crypto.sh dtls    (DTLS-SRTP, default; narayana's current mode)
#   ./scripts/set-crypto.sh sdes    (SDES-SRTP; simpler NAT traversal)
#   ./scripts/set-crypto.sh none    (no media encryption)
#
# IMPORTANT: this must MATCH narayana's per-device "Encryption" dropdown. If you
# set sdes/none here, change the narayana SIP device to the same, or the call
# will connect with no media. After running, place a test call with ./scripts/diag.sh

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF="$ROOT/asterisk/pjsip.conf"
mode="${1:-}"

case "$mode" in
  dtls) enc=dtls; avpf=yes ;;   # DTLS-SRTP uses the (S)AVPF profile
  sdes) enc=sdes; avpf=no  ;;   # SDES-SRTP uses plain RTP/SAVP
  none) enc=no;   avpf=no  ;;
  *) echo "usage: $0 dtls|sdes|none"; exit 1 ;;
esac

if grep -qE '^media_encryption = ' "$CONF"; then
  sed -i -E "s/^media_encryption = .*/media_encryption = ${enc}/" "$CONF"
else
  echo "media_encryption line not found in $CONF" >&2; exit 1
fi
sed -i -E "s/^use_avpf = .*/use_avpf = ${avpf}/" "$CONF"
echo "Set media_encryption = ${enc}, use_avpf = ${avpf} in pjsip.conf"

"$ROOT/scripts/asterisk.sh" reload
echo "Done. Now run ./scripts/diag.sh in another terminal and place a test call."
