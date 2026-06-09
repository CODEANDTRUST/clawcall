# Quickstart: clawcall in keyless dev mode

Get clawcall answering a real phone call in ~10 minutes — no Deepgram or
ElevenLabs API key required.

---

## What you need

- Node.js 20+
- A [Twilio](https://twilio.com) account with a voice-capable phone number
- A running [OpenClaw](https://github.com/openclaw/openclaw) gateway
- [ngrok](https://ngrok.com) (free tier is fine)

In keyless mode:
- **STT:** after ~2 s of audio, clawcall emits a canned transcript — enough to
  exercise the full pipeline without a Deepgram key.
- **TTS:** Twilio's built-in `<Say>` verb speaks the agent's reply — no
  ElevenLabs key needed.

---

## Step 1 — Clone and build

```bash
git clone https://github.com/CODEANDTRUST/clawcall.git
cd clawcall
npm ci
npm run build
```

## Step 2 — Configure

```bash
cp examples/quickstart/.env.example .env
```

Open `.env` and fill in the three required values:

| Variable | Where to find it |
|---|---|
| `TWILIO_ACCOUNT_SID` | [Twilio Console](https://console.twilio.com) → Account Info |
| `TWILIO_AUTH_TOKEN` | Same page, next to Account SID |
| `OPENCLAW_GATEWAY_TOKEN` | Your `openclaw.json` → `gateway.auth.token` |

Leave `PUBLIC_URL` blank for now — you'll set it after ngrok starts.

## Step 3 — Expose your local server

In a separate terminal:

```bash
ngrok http 3000
```

Copy the `https://` URL ngrok prints (e.g. `https://abc123.ngrok-free.app`) and
set it in `.env`:

```bash
PUBLIC_URL=https://abc123.ngrok-free.app
```

## Step 4 — Point your Twilio number at clawcall

1. Open the [Twilio Console](https://console.twilio.com)
2. Go to **Phone Numbers → Manage → Active numbers**
3. Click your voice-capable number
4. Under **Voice & Fax → A call comes in**, set:
   - **Webhook:** `https://abc123.ngrok-free.app/twilio/voice`
   - **HTTP method:** `POST`
5. Under **Messaging → A message comes in**, set:
   - **Webhook:** `https://abc123.ngrok-free.app/twilio/sms`
   - **HTTP method:** `POST`
6. Save

> **SMS keyless mode:** the SMS webhook needs no Deepgram or ElevenLabs key —
> text in, text out, zero extra API credentials.

## Step 5 — Start clawcall

```bash
npm start
```

You should see:

```
[clawcall] Connecting to OpenClaw gateway at ws://127.0.0.1:18789…
[clawcall] Gateway connected.
[clawcall] Listening on port 3000
[clawcall] Twilio webhook URL: https://abc123.ngrok-free.app/twilio/voice
[clawcall] Inbound policy: all
```

## Step 6 — Call your Twilio number

Call the number from any phone. Because `INBOUND_POLICY=all`, any caller is
accepted. The call flow:

1. Twilio POSTs to `/twilio/voice` — clawcall responds with TwiML that opens a
   Media Stream
2. You speak — the null STT logs your audio chunks
3. After ~2 s of silence, clawcall sends a canned transcript (`"Hello, this is
   a test call."`) to the OpenClaw gateway
4. The gateway runs the agent turn and streams back a text reply
5. Twilio's `<Say>` speaks the reply to you

---

## Verify with the smoke test

To confirm the server boots and `/health` responds without placing a real call:

```bash
# From the repo root (after npm run build)
node examples/quickstart/smoke.js
```

Expected output:

```
[smoke] Server started on port 3099
[smoke] GET /health → 200 {"status":"ok","activeCalls":0}
[smoke] PASS
```

---

## Next steps

- Switch to real providers: set `STT_PROVIDER=deepgram` + `DEEPGRAM_API_KEY`,
  and `TTS_PROVIDER=elevenlabs` + `ELEVENLABS_API_KEY` for production-quality
  voice.
- Lock down callers: set `INBOUND_POLICY=allowlist` and
  `ALLOW_FROM=+1XXXXXXXXXX` to restrict who can reach your agent.
- Add a persona: set `PERSONA_MAP` to give specific numbers a custom greeting
  and ElevenLabs voice.

See the [full README](../../README.md) for all configuration options.

---

*Built and maintained by [Code and Trust](https://www.codeandtrust.com/ai-implementation).*
*Companion guide: [Give your OpenClaw agent a phone number](https://www.codeandtrust.com/blog/openclaw-phone-calls)*
