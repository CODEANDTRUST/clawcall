/**
 * src/tts/interface.ts
 *
 * Common interface for all TTS (text-to-speech) providers.
 *
 * The interface is designed for streaming: text chunks arrive incrementally
 * from the gateway, and the provider should begin synthesising and emitting
 * audio as soon as possible (streaming TTS) rather than buffering the full
 * response. This minimises perceived latency for the caller.
 *
 * Audio output format expected by Twilio Media Streams (for playback to the
 * caller): audio/x-mulaw, 8000 Hz, 1 channel, base64-encoded per packet.
 * Providers are responsible for encoding to this format.
 */

/** A single audio packet ready to send to Twilio over the Media Stream WS. */
export interface AudioPacket {
  /** Raw mulaw audio bytes (NOT base64 — the call session handles encoding). */
  audio: Buffer;
}

export type AudioCallback = (packet: AudioPacket) => void;

/**
 * TTS provider interface.
 * One instance is created per active call session.
 */
export interface TtsProvider {
  /**
   * Queues text for synthesis and begins streaming audio back via onAudio.
   * May be called multiple times as delta chunks arrive from the gateway.
   * The provider should coalesce small chunks to avoid overly short synthesis
   * requests, but should not buffer indefinitely.
   *
   * @param text     Text chunk to synthesise.
   * @param onAudio  Called with each audio packet as it becomes available.
   */
  synthesise(text: string, onAudio: AudioCallback): Promise<void>;

  /**
   * Signals that no more text will arrive for this turn.
   * The provider should flush any buffered text and wait for all audio to be
   * emitted before resolving.
   */
  flush(): Promise<void>;

  /**
   * Immediately stops any in-progress synthesis (e.g. barge-in: the caller
   * started speaking while the agent was still talking). Discards buffered
   * audio. Must be safe to call at any point.
   */
  interrupt(): void;
}
