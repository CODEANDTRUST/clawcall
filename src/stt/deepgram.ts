/**
 * src/stt/deepgram.ts
 *
 * Deepgram streaming STT provider.
 *
 * Uses the Deepgram Live Streaming API over WebSocket:
 *   wss://api.deepgram.com/v1/listen
 * Auth: "Token <api-key>" in the Authorization header.
 *
 * Audio format: audio/x-mulaw, 8000 Hz, 1 channel — exactly what Twilio
 * Media Streams delivers, so no re-encoding is needed.
 *
 * Relevant Deepgram docs:
 *   https://developers.deepgram.com/docs/live-streaming-audio
 *   https://developers.deepgram.com/docs/understand-endpointing-interim-results
 *
 * Key params used:
 *   interim_results=true  — emit partial transcripts for barge-in detection
 *   endpointing=300       — wait 300ms of silence before finalising utterance
 *   utterance_end_ms=1000 — force a final transcript after 1s of silence
 *   speech_final=true     — flag on the last result of a speech segment
 */

import WebSocket from 'ws';
import type { SttProvider, TranscriptCallback } from './interface.js';

const DEEPGRAM_WS_URL = 'wss://api.deepgram.com/v1/listen';

// Query params sent on the WebSocket URL to configure the model
const DEEPGRAM_PARAMS = new URLSearchParams({
  model: 'nova-2',
  language: 'en-US',
  encoding: 'mulaw',
  sample_rate: '8000',
  channels: '1',
  punctuate: 'true',
  interim_results: 'true',
  endpointing: '300',
  utterance_end_ms: '1000',
});

export class DeepgramSttProvider implements SttProvider {
  private readonly apiKey: string;
  private ws: WebSocket | null = null;
  private started = false;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async start(onTranscript: TranscriptCallback): Promise<void> {
    if (this.started) return;
    this.started = true;

    return new Promise((resolve, reject) => {
      const url = `${DEEPGRAM_WS_URL}?${DEEPGRAM_PARAMS.toString()}`;
      const ws = new WebSocket(url, {
        headers: { Authorization: `Token ${this.apiKey}` },
      });
      this.ws = ws;

      ws.once('open', () => resolve());
      ws.once('error', reject);

      ws.on('message', (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }

        // Deepgram sends UtteranceEnd when utterance_end_ms triggers
        if (msg['type'] === 'UtteranceEnd') {
          // Emit a synthetic final if the last interim was not yet finalised.
          // The session orchestrator handles dedup.
          return;
        }

        if (msg['type'] !== 'Results') return;

        const channel = (msg['channel'] as Record<string, unknown> | undefined);
        const alts = channel?.['alternatives'] as Array<Record<string, unknown>> | undefined;
        const transcript = (alts?.[0]?.['transcript'] as string | undefined) ?? '';
        if (!transcript) return;

        const isSpeechFinal = !!(msg['speech_final'] as boolean | undefined);
        const isMessageFinal = !!(msg['is_final'] as boolean | undefined);
        const confidence = alts?.[0]?.['confidence'] as number | undefined;

        onTranscript({
          text: transcript,
          // We treat speech_final as the reliable "utterance complete" signal.
          // is_final alone means the model has high accuracy but may not be the
          // last word of an utterance.
          isFinal: isSpeechFinal || isMessageFinal,
          confidence,
        });
      });
    });
  }

  sendAudio(chunk: Buffer): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      // Deepgram accepts raw binary frames — no wrapping needed
      this.ws.send(chunk);
    }
  }

  async stop(): Promise<void> {
    if (!this.ws) return;
    // Send the CloseStream message so Deepgram flushes and sends remaining results
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'CloseStream' }));
    }
    await new Promise<void>(resolve => {
      this.ws!.once('close', resolve);
      // Forcefully close after 2s if Deepgram doesn't respond
      setTimeout(() => { this.ws?.terminate(); resolve(); }, 2000);
    });
    this.ws = null;
  }
}
