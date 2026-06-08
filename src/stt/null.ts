/**
 * src/stt/null.ts
 *
 * Null (no-op) STT provider for keyless development and testing.
 *
 * Instead of streaming real audio to an external API, this provider:
 *   1. Logs the audio chunk sizes to stdout so you can verify the pipeline.
 *   2. After a configurable silence period, emits a canned transcript so the
 *      rest of the call pipeline (gateway → TTS → audio-out) can be exercised
 *      without any API keys.
 *
 * Set STT_PROVIDER=null in .env to use this provider.
 */

import type { SttProvider, TranscriptCallback } from './interface.js';

/** How long to wait after receiving audio before emitting the canned response. */
const CANNED_DELAY_MS = 2000;
const CANNED_TEXT = 'Hello, this is a test call.';

export class NullSttProvider implements SttProvider {
  private callback: TranscriptCallback | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chunkCount = 0;

  async start(onTranscript: TranscriptCallback): Promise<void> {
    this.callback = onTranscript;
    console.log('[STT:null] Started — will emit canned transcript after first audio');
  }

  sendAudio(chunk: Buffer): void {
    this.chunkCount++;
    if (this.chunkCount % 50 === 0) {
      // Log every 50th chunk (~1s at Twilio's 20ms packet rate) to avoid spam
      console.log(`[STT:null] Received ${this.chunkCount} audio chunks (${chunk.length} bytes each)`);
    }

    // Reset the silence timer on each audio chunk to simulate endpointing
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      console.log(`[STT:null] Emitting canned transcript: "${CANNED_TEXT}"`);
      this.callback?.({ text: CANNED_TEXT, isFinal: true, confidence: 1.0 });
    }, CANNED_DELAY_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    console.log(`[STT:null] Stopped after ${this.chunkCount} total audio chunks`);
  }
}
