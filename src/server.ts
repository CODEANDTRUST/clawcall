/**
 * src/server.ts
 *
 * HTTP + WebSocket server for clawcall.
 *
 * Endpoints:
 *   POST /twilio/voice   — Twilio inbound call webhook; returns TwiML that
 *                          opens a Media Stream to our /twilio/stream WS.
 *   GET  /twilio/stream  — Twilio Media Streams WebSocket; one connection per
 *                          active call, handles audio in both directions.
 *   GET  /health         — Simple liveness probe.
 *
 * Security:
 *   - All Twilio webhook POSTs are verified with the Twilio request signature
 *     (using the official twilio npm package validator).
 *   - Inbound callers are checked against the allowlist before any gateway
 *     traffic is initiated.
 *
 * Concurrency:
 *   - One GatewayClient WebSocket is shared across all active calls (the
 *     gateway's protocol supports multiplexed turns via idempotency keys).
 *   - One CallSession is created per active Twilio WS connection.
 */

import Fastify from 'fastify';
import fastifyWebSocket from '@fastify/websocket';
import fastifyFormBody from '@fastify/formbody';
import twilio from 'twilio';
import { getConfig } from './config.js';
import { GatewayClient } from './gateway/client.js';
import { CallSession } from './call-session.js';
import { DeepgramSttProvider } from './stt/deepgram.js';
import { NullSttProvider } from './stt/null.js';
import { ElevenLabsTtsProvider } from './tts/elevenlabs.js';
import { TwilioSayTtsProvider } from './tts/twilio-say.js';
import type { SttProvider } from './stt/interface.js';
import type { TtsProvider } from './tts/interface.js';

// ─── Startup ─────────────────────────────────────────────────────────────────

async function main() {
  const config = getConfig();

  // Build the shared gateway connection (reconnected on close)
  const gateway = new GatewayClient({
    gatewayUrl: config.gatewayUrl,
    token: config.gatewayToken,
    agentId: config.agentId,
    onDebugEvent: config.debug ? (e) => console.debug('[gateway:event]', JSON.stringify(e)) : undefined,
  });

  console.log(`[clawcall] Connecting to OpenClaw gateway at ${config.gatewayUrl}…`);
  await gateway.connect();
  console.log('[clawcall] Gateway connected.');

  // ── Fastify setup ──────────────────────────────────────────────────────────
  const app = Fastify({ logger: config.debug });
  await app.register(fastifyWebSocket);
  await app.register(fastifyFormBody);

  // ── Active sessions map: streamSid → CallSession ──────────────────────────
  const sessions = new Map<string, CallSession>();

  // ── Twilio signature validator ─────────────────────────────────────────────
  const twilioValidator = new twilio.RequestClient();
  void twilioValidator; // suppress unused warning — we use validateRequest directly

  /**
   * Verifies the Twilio X-Twilio-Signature header to ensure the POST is
   * genuinely from Twilio and hasn't been tampered with.
   * Returns true if valid, false if invalid or signature is missing.
   */
  function verifyTwilioSignature(
    url: string,
    params: Record<string, string>,
    signature: string | undefined,
  ): boolean {
    if (!signature) return false;
    return twilio.validateRequest(
      config.twilioAuthToken,
      signature,
      url,
      params,
    );
  }

  /**
   * Checks whether a caller's E.164 number is allowed to reach the agent.
   * Always returns true when inboundPolicy is 'all'.
   */
  function isCallerAllowed(callerNumber: string): boolean {
    if (config.inboundPolicy === 'all') return true;
    return config.allowFrom.includes(callerNumber);
  }

  /**
   * Looks up any per-number persona override for the Twilio "To" number.
   */
  function getPersona(toNumber: string) {
    return config.personaMap.find(p => p.from === toNumber);
  }

  // ── POST /health ───────────────────────────────────────────────────────────
  app.get('/health', async (_req, reply) => {
    return reply.send({ status: 'ok', activeCalls: sessions.size });
  });

  // ── POST /twilio/voice ─────────────────────────────────────────────────────
  /**
   * Twilio calls this webhook when an inbound call arrives on your number.
   *
   * Flow:
   *   1. Verify Twilio signature (reject spoofed webhooks).
   *   2. Check caller against allowlist (hang up blocked callers).
   *   3. Return TwiML that instructs Twilio to open a bidirectional Media
   *      Stream to our /twilio/stream WebSocket endpoint.
   */
  app.post('/twilio/voice', async (request, reply) => {
    const body = request.body as Record<string, string>;
    const signature = request.headers['x-twilio-signature'] as string | undefined;
    const fullUrl = `${config.publicUrl}/twilio/voice`;

    // Signature check (skip in test mode where PUBLIC_URL may not match)
    if (process.env['SKIP_TWILIO_SIG'] !== 'true') {
      if (!verifyTwilioSignature(fullUrl, body, signature)) {
        console.warn('[voice] Rejected request with invalid Twilio signature');
        return reply.status(403).send('Forbidden');
      }
    }

    const callerNumber = body['From'] ?? '';
    const toNumber = body['To'] ?? '';

    if (!isCallerAllowed(callerNumber)) {
      console.log(`[voice] Rejected blocked caller: ${callerNumber}`);
      // Return TwiML that hangs up cleanly (no busy signal, just end)
      return reply
        .header('Content-Type', 'text/xml')
        .send('<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>');
    }

    const persona = getPersona(toNumber);
    const greeting = persona?.greeting ?? '';

    console.log(`[voice] Accepted call from ${callerNumber} to ${toNumber}`);

    // Build the Media Stream TwiML.
    // <Connect><Stream> opens a bidirectional WebSocket that carries mulaw
    // audio in both directions (inbound = caller's voice, outbound = our TTS).
    const wsUrl = config.publicUrl.replace(/^https?/, 'wss') + '/twilio/stream';
    const twiml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Response>',
      ...(greeting ? [`  <Say voice="Polly.Joanna">${escapeXml(greeting)}</Say>`] : []),
      '  <Connect>',
      `    <Stream url="${wsUrl}">`,
      `      <Parameter name="callerNumber" value="${escapeXml(callerNumber)}"/>`,
      `      <Parameter name="toNumber" value="${escapeXml(toNumber)}"/>`,
      '    </Stream>',
      '  </Connect>',
      '</Response>',
    ].join('\n');

    return reply.header('Content-Type', 'text/xml').send(twiml);
  });

  // ── POST /twilio/sms ──────────────────────────────────────────────────────
  /**
   * Twilio calls this webhook when an inbound SMS arrives on your number.
   *
   * Flow:
   *   1. Verify Twilio signature (same helper as /twilio/voice).
   *   2. Check sender against the shared allowlist (same policy as voice).
   *   3. Route the message Body through GatewayClient.agentTurn() exactly as a
   *      voice utterance would be — agent tools run, context is preserved.
   *   4. Reply with TwiML <Response><Message> so Twilio delivers the text back
   *      to the sender synchronously.
   *
   * Long / async replies: for agents that may take >15 s, swap the TwiML reply
   * for an empty <Response/> and send the reply via the Twilio REST API:
   *   const client = twilio(config.twilioAccountSid, config.twilioAuthToken);
   *   await client.messages.create({ from: toNumber, to: senderNumber, body: reply });
   * The TwiML path is simpler and covers the vast majority of use cases.
   *
   * Keyless dev mode: SMS needs neither STT nor TTS — it works with zero API
   * keys as long as the gateway is reachable.
   */
  app.post('/twilio/sms', async (request, reply) => {
    // Return 404 if SMS is administratively disabled
    if (!config.smsEnabled) {
      return reply.status(404).send('Not found');
    }

    const body = request.body as Record<string, string>;
    const signature = request.headers['x-twilio-signature'] as string | undefined;
    const fullUrl = `${config.publicUrl}/twilio/sms`;

    // Signature verification — same logic as /twilio/voice
    if (process.env['SKIP_TWILIO_SIG'] !== 'true') {
      if (!verifyTwilioSignature(fullUrl, body, signature)) {
        console.warn('[sms] Rejected request with invalid Twilio signature');
        return reply.status(403).send('Forbidden');
      }
    }

    const senderNumber = body['From'] ?? '';
    const toNumber    = body['To']   ?? '';
    const messageBody = body['Body'] ?? '';

    // Allowlist check — same policy as voice; blocked senders get no reply
    if (!isCallerAllowed(senderNumber)) {
      console.log(`[sms] Rejected blocked sender: ${senderNumber}`);
      // Return an empty TwiML response — no message sent back, no error exposed
      return reply
        .header('Content-Type', 'text/xml')
        .send('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    }

    console.log(`[sms] Accepted SMS from ${senderNumber} to ${toNumber}: "${messageBody}"`);

    // Determine the session key — reuses the same per-caller/shared logic as voice
    // so SMS and voice to the same number share conversation context.
    const sessionKey = config.sessionScope === 'per-caller'
      ? `clawcall:${senderNumber}`
      : 'clawcall:shared';

    let agentReply: string;
    try {
      // Route the SMS body through the gateway as a full agent turn.
      // onDelta is a no-op here — we collect the complete reply and return it
      // in one TwiML <Message> rather than streaming chunks back over SMS.
      agentReply = await gateway.agentTurn(sessionKey, messageBody, () => {});
    } catch (err) {
      console.error(`[sms] Gateway error for ${senderNumber}:`, err);
      agentReply = "I'm sorry, I encountered an error processing your message. Please try again.";
    }

    // Twilio SMS has a 1600-character body limit. Truncate gracefully if the
    // agent reply exceeds it (rare in practice but worth guarding).
    const SMS_MAX_CHARS = 1600;
    const truncated = agentReply.length > SMS_MAX_CHARS
      ? agentReply.slice(0, SMS_MAX_CHARS - 1) + '…'
      : agentReply;

    // Respond with TwiML <Message> — Twilio delivers this as a reply SMS
    const twiml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Response>',
      `  <Message>${escapeXml(truncated)}</Message>`,
      '</Response>',
    ].join('\n');

    return reply.header('Content-Type', 'text/xml').send(twiml);
  });

  // ── WS /twilio/stream ──────────────────────────────────────────────────────
  /**
   * Twilio Media Streams WebSocket endpoint.
   * One connection per active call. Handles three event types:
   *   'start'  — call metadata + stream SID; create the CallSession.
   *   'media'  — base64 mulaw audio chunk from the caller; forward to STT.
   *   'stop'   — call ended; tear down the session.
   */
  app.get('/twilio/stream', { websocket: true }, (socket, _req) => {
    let session: CallSession | null = null;

    socket.on('message', async (rawMsg) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawMsg.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const event = msg['event'] as string;

      if (event === 'start') {
        const startData = msg['start'] as Record<string, unknown>;
        const streamSid = startData?.['streamSid'] as string ?? '';
        const customParams = startData?.['customParameters'] as Record<string, string> ?? {};
        const callerNumber = customParams['callerNumber'] ?? '';
        const toNumber = customParams['toNumber'] ?? '';

        const persona = getPersona(toNumber);

        // Create provider instances for this call
        const stt: SttProvider = config.sttProvider === 'deepgram'
          ? new DeepgramSttProvider(config.deepgramApiKey!)
          : new NullSttProvider();

        const tts: TtsProvider = config.ttsProvider === 'elevenlabs'
          ? new ElevenLabsTtsProvider(config.elevenLabsApiKey!, persona?.voiceId ?? config.elevenLabsVoiceId)
          : new TwilioSayTtsProvider();

        session = new CallSession({
          ws: socket as unknown as import('ws').WebSocket,
          gateway,
          stt,
          tts,
          config,
          callerNumber,
          streamSid,
          greeting: persona?.greeting,
        });

        sessions.set(streamSid, session);
        console.log(`[stream] Call started — streamSid=${streamSid} caller=${callerNumber}`);

        await session.start().catch(err => {
          console.error(`[stream] Session start error for ${streamSid}:`, err);
        });
        return;
      }

      if (event === 'media' && session) {
        const mediaData = msg['media'] as Record<string, unknown>;
        const payload = mediaData?.['payload'] as string;
        if (payload) session.handleAudio(payload);
        return;
      }

      if (event === 'stop' && session) {
        const stopData = msg['stop'] as Record<string, unknown>;
        const streamSid = stopData?.['streamSid'] as string ?? '';
        sessions.delete(streamSid);
        await session.close();
        session = null;
        return;
      }
    });

    socket.on('close', async () => {
      if (session) {
        await session.close();
        session = null;
      }
    });

    socket.on('error', (err) => {
      console.error('[stream] WebSocket error:', err);
    });
  });

  // ── Start listening ────────────────────────────────────────────────────────
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[clawcall] Listening on port ${config.port}`);
  console.log(`[clawcall] Voice webhook URL: ${config.publicUrl}/twilio/voice`);
  if (config.smsEnabled) {
    console.log(`[clawcall] SMS webhook URL:   ${config.publicUrl}/twilio/sms`);
  }
  console.log(`[clawcall] Inbound policy: ${config.inboundPolicy}${config.inboundPolicy === 'allowlist' ? ` (${config.allowFrom.join(', ')})` : ''}`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Escapes special XML characters to prevent TwiML injection. */
function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ── Entry point ───────────────────────────────────────────────────────────────
main().catch(err => {
  console.error('[clawcall] Fatal startup error:', err);
  process.exit(1);
});
