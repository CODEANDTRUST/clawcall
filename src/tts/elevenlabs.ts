/**
 * src/tts/elevenlabs.ts
 *
 * ElevenLabs streaming TTS provider.
 *
 * Uses the ElevenLabs WebSocket streaming endpoint:
 *   wss://api.elevenlabs.io/v1/text-to-speech/{voiceId}/stream-input
 *
 * Docs: https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input
 *
 * Audio output format: ElevenLabs returns MP3 (pcm_44100 or mp3_44100_128 etc.)
 * by default. Twilio Media Streams requires audio/x-mulaw 8000 Hz.
 *
 * ENCODING NOTE: Full transcoding (MP3 → PCM → mulaw) requires a native
 * codec library (ffmpeg / fluent-ffmpeg). To keep this connector dependency-
 * light and portable, we request output_format=ulaw_8000 from ElevenLabs
 * (supported since their v2 API — returns raw mulaw at 8kHz directly).
 * If your ElevenLabs plan doesn't support ulaw_8000, set output_format to
 * mp3_44100_128 and add an ffmpeg transcoding step here.
 */

import WebSocket from 'ws';
import type { TtsProvider, AudioCallback } from './interface.js';

const EL_WS_BASE = 'wss://api.elevenlabs.io/v1/text-to-speech';

/** ElevenLabs model — Flash v2.5 is their lowest-latency streaming model. */
const EL_MODEL_ID = 'eleven_flash_v2_5';

export class ElevenLabsTtsProvider implements TtsProvider {
  private readonly apiKey: string;
  private readonly voiceId: string;
  private ws: WebSocket | null = null;
  private interrupted = false;
  /** Queue of text chunks waiting to be sent once the WS is open. */
  private textQueue: string[] = [];
  private wsReady = false;

  constructor(apiKey: string, voiceId: string) {
    this.apiKey = apiKey;
    this.voiceId = voiceId;
  }

  // ── TtsProvider implementation ─────────────────────────────────────────────

  async synthesise(text: string, onAudio: AudioCallback): Promise<void> {
    if (this.interrupted) return;

    if (!this.ws) {
      await this.openConnection(onAudio);
    }

    // Send text chunk to ElevenLabs
    this.sendText(text);
  }

  async flush(): Promise<void> {
    if (!this.ws || this.interrupted) return;
    // Send flush signal so ElevenLabs synthesises any remaining buffered text
    if (this.wsReady && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ text: '', flush: true }));
    }
    // Wait for the EOS event from ElevenLabs or connection close
    await new Promise<void>(resolve => {
      const done = () => resolve();
      this.ws?.once('close', done);
      // Resolve after 5s max to avoid hanging if ElevenLabs doesn't close
      setTimeout(done, 5000);
    });
  }

  interrupt(): void {
    this.interrupted = true;
    if (this.ws) {
      this.ws.terminate();
      this.ws = null;
    }
    this.textQueue = [];
    this.wsReady = false;
  }

  // ── Internal helpers ───────────────────────────────────────────────────────

  private async openConnection(onAudio: AudioCallback): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = `${EL_WS_BASE}/${this.voiceId}/stream-input` +
        `?model_id=${EL_MODEL_ID}&output_format=ulaw_8000`;

      const ws = new WebSocket(url, {
        headers: { 'xi-api-key': this.apiKey },
      });
      this.ws = ws;

      ws.once('open', () => {
        this.wsReady = true;
        // ElevenLabs requires an initial BOS (beginning-of-stream) message
        ws.send(JSON.stringify({
          text: ' ', // single space triggers BOS
          voice_settings: { stability: 0.5, similarity_boost: 0.8 },
          generation_config: { chunk_length_schedule: [120, 160, 250, 290] },
        }));
        // Flush any text that arrived before the WS was ready
        this.textQueue.forEach(t => this.sendText(t));
        this.textQueue = [];
        resolve();
      });

      ws.once('error', reject);

      ws.on('message', (raw) => {
        if (this.interrupted) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg['audio']) {
          // ElevenLabs sends audio as base64-encoded ulaw (when output_format=ulaw_8000)
          const audioBuf = Buffer.from(msg['audio'] as string, 'base64');
          onAudio({ audio: audioBuf });
        }

        // isFinal signals the end of this synthesis stream
        if (msg['isFinal']) {
          ws.close();
        }
      });
    });
  }

  private sendText(text: string): void {
    if (!this.ws || this.interrupted) return;
    if (!this.wsReady || this.ws.readyState !== WebSocket.OPEN) {
      // Buffer until the connection is ready
      this.textQueue.push(text);
      return;
    }
    this.ws.send(JSON.stringify({ text }));
  }
}
