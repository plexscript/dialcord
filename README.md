# Discord ↔ PSTN Voice Bridge

A Discord bot that **dials real phone numbers** through a self-hosted **Asterisk**
PBX (trunked to **narayana.im**), plays the call audio into a Discord voice
channel, and sends the voice of people speaking in that channel back to the phone
— a two-way bridge between a Discord voice channel and the telephone network.

```
  PSTN        narayana.im (SIP/TLS+SRTP)      Asterisk (Docker)            Node bot                Discord
 ┌─────┐  SIP/RTP   ┌──────────┐  AudioSocket TCP  ┌──────────────────────┐  Opus/UDP  ┌──────────┐
 │phone│◄─────────►│ narayana │◄──(slin 8k mono)──►│ audio bridge + mixer │◄──────────►│  voice   │
 └─────┘           └──────────┘   ARI ctrl :8088   └──────────────────────┘            │ channel  │
                                                                                        └──────────┘
```

## ⚠️ Important: Discord DAVE E2EE (voice receive)

Since **2026-03-02** Discord enforces **DAVE end-to-end encryption** on non-stage
voice. Effect on this project:

- **Phone → Discord (playback): works.**
- **Discord → Phone (capturing members' speech):** depends on voice *receive*,
  which is currently unreliable/broken in `@discordjs/voice` under enforced DAVE.
  `@snazzah/davey` is installed (required even to connect — without it the gateway
  rejects with close code **4017**), but receive may still fail with
  `DecryptionFailed(UnencryptedWhenPassthroughDisabled)`.

**Build the working direction first.** Before relying on Discord → Phone, run the
receive spike (below). If it fails, implement that one leg as a small **py-cord
sidecar** that receives audio and forwards 48 kHz PCM to the Node mixer over a
local socket — only `src/discord/voice.js`'s receive wiring needs to change.

## Prerequisites

- **Node.js ≥ 20**, **FFmpeg**, **Docker + docker compose** (for Asterisk).
- A **narayana.im** SIP account with outbound calling enabled and some balance.
  A DID (virtual number) is optional, but recommended so you have a real caller
  ID and can receive calls.
- A **Discord application + bot** (token + client ID) with the **Server Members**
  not required, but the bot needs the `Connect`/`Speak` voice permissions and the
  `applications.commands` scope when invited.

Native modules (`@discordjs/opus`, `sodium-native`, `better-sqlite3`) compile on
install — make sure `build-essential` and `python3` are present.

## Setup

```bash
cp .env.example .env        # then fill in the values (see below)
npm install                 # builds native modules; run `npm run deps` to verify
```

`asterisk/pjsip.conf` holds your narayana account config (server
`rdx.narayana.im`, your SIP login/username, DTLS-SRTP media over TLS
signaling). It contains the SIP password, so it is gitignored — create it from
your narayana credentials and keep it private.
`asterisk/ari.conf`'s password must match `ARI_PASSWORD` in `.env` (both default
to `change-me-ari`).

### `.env` essentials

| Var | What |
|-----|------|
| `DISCORD_TOKEN`, `DISCORD_CLIENT_ID` | from the Discord developer portal |
| `DISCORD_GUILD_ID` | your test server ID (instant command registration) |
| `ALLOWED_USER_IDS` / `ALLOWED_ROLE_IDS` | **who may `/dial`** — required, fails closed if empty |
| `ARI_PASSWORD` | must match `asterisk/ari.conf` |
| `CALLER_ID` | your narayana DID in E.164 (optional) |
| `ALLOWED_DIAL_PREFIXES` | e.g. `1,44` to restrict destinations; empty = all |

## Run

```bash
docker compose up -d                         # start Asterisk
docker exec asterisk-bridge asterisk -rx 'pjsip show registrations'   # expect "Registered"
npm run register                             # register slash commands (once)
npm start                                    # start the bot
```

In Discord: `/join` (or just `/dial`), then `/dial +1...`. Use `/dtmf 1234#` for
phone menus, `/hangup` to end, `/leave` to disconnect the bot.

## Commands

| Command | Who | Action |
|---------|-----|--------|
| `/join` | anyone | bot joins your voice channel |
| `/dial <number>` | authorized | dial a number, bridge audio |
| `/dtmf <digits>` | authorized | send touch-tones to the call |
| `/hangup` | authorized | end the active call |
| `/leave` | authorized | hang up + leave the channel |

## Milestone testing

1. **Asterisk + trunk:** `docker compose up`; registration shows `Registered`.
   Debug with `docker exec asterisk-bridge asterisk -rx 'pjsip set logger on'`.
2. **Manual call:** `docker exec asterisk-bridge asterisk -rx 'channel originate PJSIP/+1YOURCELL@narayana application Playback demo-congrats'` → your phone rings.
3. **Phone → Discord:** `/dial <your cell>`, talk into the cell, hear it in Discord.
4. **Receive spike (gate for Discord → Phone):** with the bot in a channel, speak;
   watch logs for `DTMF`/mixer activity. If you see `DecryptionFailed`, voice
   receive is blocked by DAVE → use the py-cord sidecar fallback.
5. **Discord → Phone:** speak in Discord, hear it on the cell.
6. **DTMF:** `/dial` an IVR, `/dtmf 1`.
7. **Recording/logging:** after `/hangup`, find the WAV in `data/recordings/` and
   the row in `data/calls.db` (`sqlite3 data/calls.db 'select * from calls'`).

## How it works (code map)

- `src/audiosocket/` — TCP server + wire-protocol framing (header big-endian,
  PCM little-endian; `0x10` = 8 kHz mono SLIN).
- `src/asterisk/` — ARI: `originate` (trunk leg + `externalMedia` audiosocket leg
  + mixing bridge), `dtmf`, `recording`.
- `src/audio/` — `resample` (8k↔48k; FFmpeg up, JS down), `mixer` (multi-speaker
  sum/clip), `jitter` (20 ms pacer — steady cadence to the phone).
- `src/discord/` — client, voice (play + receive), slash commands.
- `src/bridge/callSession.js` — ties one AudioSocket connection to one Discord
  voice connection; `CallManager` tracks per-guild connections/sessions.
- `src/store/calls.js` — SQLite call log.

## Troubleshooting

- **Registration fails:** most likely the signaling transport/port. Config
  defaults to **TLS on 5061**; if narayana wants plain UDP, switch the
  registration + endpoint `transport` to `transport-udp` and drop `:5061` from
  `server_uri`/`contact` (see the header notes in `asterisk/pjsip.conf`). Watch
  with `docker exec asterisk-bridge asterisk -rx 'pjsip set logger on'`.
- **No audio / one-way audio:** classic NAT/RTP issue. Set `external_media_address`
  + `external_signaling_address` + `local_net` in `asterisk/pjsip.conf` to your
  WAN IP. Confirm `rtp_symmetric`, `force_rport`, `rewrite_contact`.
- **Garbled audio / DTLS-SRTP errors:** narayana uses **DTLS-SRTP**
  (`media_encryption = dtls`, auto-generated cert). If media won't negotiate, try
  toggling `use_avpf` (yes↔no) on the `[narayana]` endpoint.
- **Calls rejected despite registration:** narayana may want the destination in a
  specific format, or your account **PIN**. The bot dials international
  digits without `+`; check `pjsip set logger on` for the SIP response code.
- **Robotic/choppy phone audio:** that's the 20 ms pacer underrunning — check CPU
  and FFmpeg health; the mixer silence-fills, so persistent choppiness means
  frames aren't arriving on time.
- **Bot won't connect to voice (close code 4017):** `@snazzah/davey` missing or
  failed to build — `npm run deps` should list DAVE as available.
- **ARI 401:** `ARI_PASSWORD` ≠ `asterisk/ari.conf` password.

## Legal / safety

- **Call recording is regulated.** Many US states (and other countries) require
  all-party consent. `RECORDING_ENABLED=true` by default — announce recording,
  make it opt-in where required, and keep recordings secure. This is your
  responsibility.
- **Toll-fraud / abuse:** `/dial` is permission-gated and fails closed; keep
  `MAX_CONCURRENT_CALLS` low, use `ALLOWED_DIAL_PREFIXES`, and keep a low balance
  on the trunk.
