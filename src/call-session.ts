/**
 * src/call-session.ts
 *
 * CallSession — orchestrates a single inbound phone call end-to-end.
 *
 * Data flow per utterance:
 *   Twilio Media Stream (mulaw audio)
 *     → STT provider (streaming transcription)
 *     → GatewayClient.agentTurn() (OpenClaw agent turn — tools run here)
 *     → TTS provider (streaming synthesis)
 *     → Twilio Media Stream (mulaw audio back to caller)
 *
 * Barge-in: when the STT detects speech while the agent is talking, we call
 * tts.interrupt() to stop outgoing audio immediately, then start a new agent
 * turn with the new utterance.
 *
 * One CallSession is created per WebSocket connection from Twilio (i.e. per
 * call). The server creates it on the 'start' Media Streams event and destroys
 * it on 'stop'.
 */

import type WebSocket from 'ws';
import type { GatewayClient } from './gateway/client.js';
import type { SttProvider } from './stt/interface.js';
import type { TtsProvider, AudioCallback } from './tts/interface.js';
import type { Config } from './config.js';

// How many characters of agent text to buffer before starting TTS synthesis.
// Lower = faster first audio but more TTS API round-trips.
const TTS_CHUNK_MIN_CHARS = 40;

export interface CallSessionOptions {
  /** The Twilio WebSocket for this call (already in OPEN state). */
  ws: WebSocket;
  /** Pre-connected GatewayClient shared across sessions. */
  gateway: GatewayClient;
  /** STT provider (one per session — already started). */
  stt: SttProvider;
  /** TTS provider (one per session). */
  tts: TtsProvider;
  /** Resolved config. */
  config: Config;
  /** Caller E.164 number (from Twilio 'start' event). */
  callerNumber: string;
  /** Twilio stream SID for this call (used to send audio back). */
  streamSid: string;
  /** Optional greeting to speak when the call is first answered. */
  greeting?: string;
}

export class CallSession {
  private readonly opts: CallSessionOptions;
  /** True while the agent is mid-turn and producing TTS audio. */
  private agentSpeaking = false;
  /** Pending utterance queued during barge-in, to process after interrupt. */
  private pendingUtterance: string | null = null;
  /** True once the session has been torn down. */
  private closed = false;

  constructor(opts: CallSessionOptions) {
    this.opts = opts;
  }

  /**
   * Starts the session: wires STT callbacks and speaks the greeting (if any).
   * Must be called once after construction, before audio arrives.
   */
  async start(): Promise<void> {
    const { stt, config } = this.opts;

    // Wire STT → agent turn pipeline
    await stt.start((event) => {
      if (!event.isFinal || !event.text.trim()) return;

      if (this.agentSpeaking) {
        // Barge-in: caller spoke while agent was talking
        this.opts.tts.interrupt();
        this.agentSpeaking = false;
        // Queue the utterance; processUtterance will pick it up
        this.pendingUtterance = event.text;
      }

      void this.processUtterance(event.text);
    });

    // Speak the greeting if one is configured for this number
    const greeting = this.opts.greeting
      ?? (config.debug ? 'Hello, this is your OpenClaw agent. How can I help?' : undefined);

    if (greeting) {
      await this.speakText(greeting);
    }
  }

  /**
   * Called by the server for each Twilio 'media' WebSocket event.
   * Decodes the base64 mulaw payload and forwards raw bytes to the STT provider.
   */
  handleAudio(base64Payload: string): void {
    if (this.closed) return;
    const audioBuf = Buffer.from(base64Payload, 'base64');
    this.opts.stt.sendAudio(audioBuf);
  }

  /**
   * Tears down the session cleanly: stops STT, interrupts TTS, logs summary.
   * Called by the server on the Twilio 'stop' event or WS close.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.opts.tts.interrupt();
    await this.opts.stt.stop();
    console.log(`[session:${this.opts.callerNumber}] Call ended`);
  }

  // ── Internal ───────────────────────────────────────────────────────────────

  /**
   * Sends a caller utterance through the OpenClaw gateway and streams the
   * agent's reply to TTS → Twilio audio out.
   *
   * This is the heart of the #71262 fix: by going through the gateway's
   * chat.send method, the agent has access to ALL its configured tools
   * (calendar, memory, send-message, etc.) during the call.
   */
  private async processUtterance(text: string): Promise<void> {
    if (this.closed) return;

    // Determine the session key for this caller
    const sessionKey = this.opts.config.sessionScope === 'per-caller'
      ? `clawcall:${this.opts.callerNumber}`
      : 'clawcall:shared';

    this.agentSpeaking = true;

    // Buffer to accumulate delta text before sending to TTS in chunks
    let ttsBuffer = '';
    const audioCallback: AudioCallback = (packet) => {
      this.sendAudioToTwilio(packet.audio);
    };

    try {
      await this.opts.gateway.agentTurn(
        sessionKey,
        text,
        async (delta) => {
          if (this.closed || !this.agentSpeaking) return;

          // Accumulate deltas; synthesise once we have enough text to avoid
          // many tiny TTS requests (which increase latency and API calls)
          ttsBuffer += delta;
          if (ttsBuffer.length >= TTS_CHUNK_MIN_CHARS || delta.endsWith('.') || delta.endsWith('?') || delta.endsWith('!')) {
            const chunk = ttsBuffer;
            ttsBuffer = '';
            await this.opts.tts.synthesise(chunk, audioCallback);
          }
        },
      );

      // Flush any remaining buffered text
      if (ttsBuffer.length > 0 && this.agentSpeaking && !this.closed) {
        await this.opts.tts.synthesise(ttsBuffer, audioCallback);
        ttsBuffer = '';
      }
      await this.opts.tts.flush();

    } catch (err) {
      console.error(`[session:${this.opts.callerNumber}] Agent turn error:`, err);
      // Speak an apology so the caller isn't left in silence
      if (!this.closed) {
        await this.speakText("I'm sorry, I encountered an error. Please try again.");
      }
    } finally {
      this.agentSpeaking = false;

      // Process any utterance that arrived during barge-in
      if (this.pendingUtterance && !this.closed) {
        const pending = this.pendingUtterance;
        this.pendingUtterance = null;
        void this.processUtterance(pending);
      }
    }
  }

  /**
   * Speaks a literal string (not via the gateway) — used for greetings and
   * error messages. Routes through the TTS provider the same way agent replies do.
   */
  private async speakText(text: string): Promise<void> {
    const audioCallback: AudioCallback = (packet) => {
      this.sendAudioToTwilio(packet.audio);
    };
    await this.opts.tts.synthesise(text, audioCallback);
    await this.opts.tts.flush();
  }

  /**
   * Wraps a raw mulaw Buffer in a Twilio Media Streams 'media' event and sends
   * it over the WebSocket back to Twilio, which plays it to the caller.
   *
   * Twilio Media Streams audio-out format:
   *   { event: 'media', streamSid, media: { payload: <base64 mulaw> } }
   */
  private sendAudioToTwilio(audio: Buffer): void {
    if (this.closed) return;
    const { ws, streamSid } = this.opts;
    if (ws.readyState !== ws.OPEN) return;

    const msg = JSON.stringify({
      event: 'media',
      streamSid,
      media: { payload: audio.toString('base64') },
    });
    ws.send(msg);
  }
}
