#!/usr/bin/env bash
# One-shot media diagnostic. Turns on Asterisk SIP+RTP logging, captures while
# you place a test call, then prints a verdict on where the audio is dying.
#
#   ./scripts/diag.sh [seconds]      (default 35)
#
# Usage: run this, then immediately /dial in Discord and TALK INTO THE PHONE.

set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKER="sudo docker"
NAME="asterisk-bridge"
SECS="${1:-35}"
LOG=/tmp/dialcord-diag.log
WAN="136.49.53.46"
TRUNK_IP="185.235.143.10"   # narayana media host seen in the SDP

$DOCKER exec "$NAME" asterisk -rx 'pjsip set logger on' >/dev/null 2>&1
$DOCKER exec "$NAME" asterisk -rx 'rtp set debug on'    >/dev/null 2>&1
$DOCKER exec "$NAME" asterisk -rx 'core set verbose 3'  >/dev/null 2>&1

echo "############################################################"
echo "#  >>> DIAL IN DISCORD NOW and TALK INTO THE PHONE <<<      "
echo "#  Capturing Asterisk SIP+RTP for ${SECS}s...               "
echo "############################################################"
# Sleep for the capture window, then pull the logs from that window with --since
# (non-following, so it returns immediately — no hanging follow stream).
for ((i=SECS; i>0; i--)); do printf "\r  %2ds left... " "$i"; sleep 1; done
printf "\r  capturing logs...   \n"
$DOCKER logs --since "$((SECS + 2))s" "$NAME" > "$LOG" 2>&1 || true
$DOCKER exec "$NAME" asterisk -rx 'rtp set debug off' >/dev/null 2>&1 || true

inbound=$(grep -c 'RTP packet from' "$LOG" 2>/dev/null || true);  inbound=${inbound:-0}
outbound=$(grep -c 'RTP packet to'  "$LOG" 2>/dev/null || true);  outbound=${outbound:-0}

echo
echo "================= MEDIA PATH ANALYSIS ====================="
echo "SDP media addresses seen (c=IN IP4):"
grep -hE 'c=IN IP4' "$LOG" 2>/dev/null | sort -u | sed 's/^/    /' || echo "    (none)"
echo
echo "  - our INVITE should advertise WAN $WAN (not a 172.26.x private IP)"
echo
echo "DTLS setup roles offered (a=setup):"
grep -hE 'a=setup' "$LOG" 2>/dev/null | sort | uniq -c | sed 's/^/    /' || echo "    (none)"
echo
echo "RTP flow during capture:"
echo "    outbound (bot/Asterisk -> phone): $outbound packets"
echo "    inbound  (phone -> Asterisk)    : $inbound packets"
echo
echo "DTLS / SRTP / SSL log lines:"
grep -iE 'dtls|srtp|ssl|handshake|timed out|retransmit' "$LOG" 2>/dev/null \
  | grep -ivE 'a=fingerprint|a=setup' | tail -15 | sed 's/^/    /' || echo "    (none)"
echo
echo "========================= VERDICT ========================="
if [ "$inbound" -gt 0 ]; then
  echo "  Inbound media IS arriving ($inbound pkts from the phone)."
  echo "  => NOT a NAT problem. If you still hear nothing, it's a"
  echo "     DTLS/SRTP decode or codec issue — fixable in config."
else
  echo "  NO inbound media (0 packets from the phone), while"
  echo "  outbound = $outbound. The phone's audio is not crossing the"
  echo "  NAT into Asterisk."
  if grep -qiE 'dtls|handshake|timed out|retransmit' "$LOG" 2>/dev/null; then
    echo "  DTLS activity seen but no media => handshake not completing"
    echo "  through the double-NAT."
  fi
  echo "  => Best next step on Windows 10: switch narayana to SDES-SRTP"
  echo "     (dashboard) and run:  ./scripts/set-crypto.sh sdes"
  echo "     If that fails too, host Asterisk on a public IP (VPS)."
fi
echo "==========================================================="
echo "(full capture saved at $LOG)"
