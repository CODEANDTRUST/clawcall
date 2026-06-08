/**
 * src/stt/interface.ts
 *
 * Common interface for all STT (speech-to-text) providers.
 * Each provider wraps a streaming audio pipeline: it receives raw mulaw/PCM
 * chunks from Twilio Media Streams and emits transcript events.
 *
 * Pluggable design: swap providers by changing STT_PROVIDER in .env with
 * zero changes to the call session orchestrator.
 */

/** Emitted when a final (committed) transcript segment is available. */
export interface TranscriptEvent {
  /** The recognised text. */
  text: string;
  /** True when the provider has high confidence the utterance is complete. */
  isFinal: boolean;
  /** Confidence score 0–1 if the provider reports it. */
  confidence?: number;
}

export type TranscriptCallback = (event: TranscriptEvent) => void;

/**
 * STT provider interface.
 * One instance is created per active call session.
 */
export interface SttProvider {
  /**
   * Opens the streaming connection to the STT backend.
   * @param onTranscript  Called whenever a transcript segment arrives.
   *                      The caller should act on isFinal=true events.
   */
  start(onTranscript: TranscriptCallback): Promise<void>;

  /**
   * Sends a chunk of raw audio to the STT backend.
   * @param chunk  Buffer of audio/x-mulaw 8kHz mono bytes (NOT base64).
   *               The Twilio media payload must be decoded before calling this.
   */
  sendAudio(chunk: Buffer): void;

  /**
   * Signals that no more audio will arrive.
   * The provider should flush any buffered audio and close the upstream
   * connection cleanly, emitting a final transcript if needed.
   */
  stop(): Promise<void>;
}
