# clawcall

**Give your OpenClaw / self-hosted AI agent inbound phone calls.**

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-blue.svg)](https://www.typescriptlang.org)

A self-hostable TypeScript service that bridges Twilio inbound voice calls to an
[OpenClaw](https://github.com/openclaw/openclaw) gateway — with **working agent
tools during the call**.

---

## Why this exists

OpenClaw's 176k-member Discord has a persistent, open demand: *"I want my agent
to answer my phone."* The official `@openclaw/voice-call` plugin and community
bridges ([clawphone](https://github.com/ranacseruet/clawphone), deepclaw) all
have the same architectural gap — documented in
[openclaw/openclaw#71262](https://github.com/openclaw/openclaw/issues/71262):
in real-time voice mode, the agent **cannot invoke its gateway tools** (calendar,
memory, send-message, etc.) during a call.

**clawcall fixes this.** Instead of bolting a side LLM onto the audio stream, it
routes every caller utterance through the OpenClaw gateway's normal `chat.send`
agent turn. The gateway runs its full tool-calling loop server-side and streams
the text reply back. `clawcall` synthesises that reply to speech and delivers it
to the caller. Tools work. Memory works. Every OpenClaw plugin works.

---

## Architecture

```
              PSTN / VoIP
                  │
                  ▼
         ┌─────────────────┐
         │  Twilio Voice   │
         │  (inbound call) │
         └───────┬─────────┘
                 │ POST /twilio/voice
                 │ (TwiML: <Connect><Stream>)
                 ▼
         ┌─────────────────────────────────────────────┐
         │               clawcall server               │
         │  ┌──────────────────────────────────────┐   │
         │  │           CallSession                │   │
         │  │                                      │   │
         │  │  Twilio WS ──► STT ──► GatewayClient │   │
         │  │  (mulaw in)   (Deepgram)  (chat.send) │   │
         │  │                              │        │   │
         │  │                              ▼        │   │
         │  │                     OpenClaw Gateway  │   │
         │  │                     (agent turn —     │   │
         │  │                      tools run here)  │   │
         │  │                              │        │   │
         │  │  Twilio WS ◄── TTS ◄─────────┘        │   │
         │  │  (mulaw out) (ElevenLabs)             │   │
         │  └──────────────────────────────────────┘   │
         └─────────────────────────────────────────────┘
                 │
                 ▼
         OpenClaw Gateway
         ws://127.0.0.1:18789
         (tools: calendar, memory,
          send-message, web search…)
```

**Data flow per utterance:**
1. Twilio streams μ-law 8 kHz audio over WebSocket to `/twilio/stream`
2. Deepgram streaming STT transcribes it in real time
3. On a final transcript, `GatewayClient.agentTurn()` sends a `chat.send`
   message to the OpenClaw gateway over the protocol-v4 WebSocket
4. The gateway runs the agent's full tool-calling loop; text streams back as
   `deltaText` events
5. ElevenLabs streaming TTS synthesises each chunk as it arrives
6. μ-law audio is sent back to Twilio, which plays it to the caller
7. Barge-in: if Deepgram detects speech while audio is playing, TTS is
   interrupted immediately and a new agent turn begins

---

## Quickstart

### 1. Prerequisites

- Node.js 20+
- A running [OpenClaw](https://github.com/openclaw/openclaw) gateway
- A [Twilio](https://twilio.com) account with a voice-capable phone number
- (Optional) [Deepgram](https://deepgram.com) and [ElevenLabs](https://elevenlabs.io) API keys

### 2. Clone and install

```bash
git clone https://github.com/CODEANDTRUST/clawcall.git
cd clawcall
npm install
```

### 3. Configure

```bash
cp .env.example .env
# Edit .env — minimum required fields:
#   PUBLIC_URL, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
#   OPENCLAW_GATEWAY_TOKEN, ALLOW_FROM
```

See [Provider setup](#provider-setup) below for API key details.

### 4. Expose your server

During development, use [ngrok](https://ngrok.com) to get a public HTTPS URL:

```bash
ngrok http 3000
# Copy the https://... URL into PUBLIC_URL in your .env
```

### 5. Point your Twilio number at clawcall

In the [Twilio Console](https://console.twilio.com), set the **Voice webhook**
for your number to:

```
https://your-server.example.com/twilio/voice
```

HTTP method: **POST**

### 6. Start the server

```bash
npm run build
npm start

# or for development with hot reload:
npm run dev
```

### 7. Call it

Call your Twilio number. The agent will answer.

---

## Provider setup

### Twilio (required)

1. Create an account at [twilio.com](https://twilio.com)
2. Buy a voice-capable phone number
3. Copy your Account SID and Auth Token from the Console dashboard
4. Set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in `.env`

### OpenClaw gateway (required)

clawcall connects to your locally-running OpenClaw gateway over WebSocket.

```jsonc
// In your openclaw.json:
{
  "gateway": {
    "auth": {
      "token": "your-secret-token"  // → OPENCLAW_GATEWAY_TOKEN
    }
  }
}
```

Set `OPENCLAW_GATEWAY_URL` (default: `ws://127.0.0.1:18789`) and
`OPENCLAW_GATEWAY_TOKEN` in `.env`.

### Deepgram STT (recommended)

1. Sign up at [deepgram.com](https://deepgram.com) (free tier available)
2. Create an API key
3. Set `STT_PROVIDER=deepgram` and `DEEPGRAM_API_KEY=...` in `.env`

**Keyless dev mode:** set `STT_PROVIDER=null`. The server logs audio chunk
counts and emits a canned transcript after 2 seconds of audio — enough to
exercise the full pipeline without any API key.

### ElevenLabs TTS (recommended)

1. Sign up at [elevenlabs.io](https://elevenlabs.io) (free tier available)
2. Create an API key
3. Set `TTS_PROVIDER=elevenlabs`, `ELEVENLABS_API_KEY=...`, and optionally
   `ELEVENLABS_VOICE_ID=...` in `.env`

**Keyless dev mode:** set `TTS_PROVIDER=twilio-say`. Twilio synthesises speech
using its built-in `<Say>` verb — no ElevenLabs account needed. Latency is
higher (no streaming) but works with zero external TTS API keys.

---

## Inbound allowlist

By default (`INBOUND_POLICY=allowlist`), only numbers listed in `ALLOW_FROM`
can reach your agent. This is the recommended production configuration.

```bash
# Allow specific numbers (comma-separated E.164):
ALLOW_FROM=+18432965626,+18005551234

# Open to all callers (dev/testing only):
INBOUND_POLICY=all
```

**Important:** The allowlist authenticates the caller's reported number via the
Twilio webhook signature, which proves the request came from Twilio. It does
**not** cryptographically verify PSTN caller-ID ownership — VoIP callers can
spoof their From number. Use this as a first line of defence, not as the only
security layer for sensitive agents.

---

## Per-number persona

Map individual Twilio "To" numbers to a custom greeting and ElevenLabs voice:

```bash
PERSONA_MAP='[{"from":"+18005551234","greeting":"Welcome to Acme Corp, how can I help?","voiceId":"YOUR_VOICE_ID"}]'
```

---

## Security notes

**Prompt injection over voice:** A caller can speak arbitrary text that becomes
the agent's input. Configure your OpenClaw agent's system prompt to treat the
voice channel as untrusted user input. Do not give the agent access to tools
that execute code or send messages without confirmation unless you trust all
callers in your allowlist.

**Cost:** Each call incurs Twilio per-minute charges, Deepgram streaming
transcription costs, and ElevenLabs character costs. Set `INBOUND_POLICY=allowlist`
to prevent unexpected charges from unknown callers.

---

## Comparison

| | clawcall | `@openclaw/voice-call` | clawphone | deepclaw |
|---|---|---|---|---|
| Agent tools mid-call | **Yes** (gateway turn) | No (#71262) | No (CLI spawn) | No (side LLM) |
| Streaming STT | Deepgram | OpenAI/ElevenLabs | Twilio built-in | Deepgram |
| Streaming TTS | ElevenLabs | ElevenLabs | Twilio built-in | ElevenLabs |
| Keyless dev mode | **Yes** | No | Yes | No |
| Inbound allowlist | **Yes** | Yes | No | No |
| Self-hostable | **Yes** | Plugin only | Yes | Yes |
| Barge-in | **Yes** | Partial | No | Yes |

---

## Contributing

PRs welcome. Please open an issue first for significant changes.

```bash
npm test        # run the test suite
npm run build   # typecheck + compile
npm run lint    # ESLint
```

---

## Built and maintained by Code and Trust

[Code and Trust](https://www.codeandtrust.com/ai-implementation) builds
AI agent infrastructure for businesses.

Companion guide: [Give your OpenClaw agent a phone number](https://www.codeandtrust.com/blog/openclaw-phone-calls)

MIT License — see [LICENSE](LICENSE).
