/**
 * src/tts/twilio-say.ts
 *
 * Twilio <Say> fallback TTS provider for keyless development.
 *
 * Instead of streaming audio, this provider accumulates the full agent reply
 * and returns it as a TwiML string to be injected into a <Say> verb.
 * The actual audio generation happens inside Twilio's infrastructure —
 * no external TTS key needed.
 *
 * LIMITATION: This provider cannot stream audio in real time; the caller
 * hears silence until the full agent reply is assembled. Use ElevenLabs for
 * production to minimise perceived latency.
 *
 * The call session checks provider.getAccumulatedText() after flush() and,
 * if non-empty, signals the Twilio call to play the text via a TwiML redirect.
 * See CallSession.handleTwilioSay() for the integration point.
 */

import type { TtsProvider, AudioCallback } from './interface.js';

export class TwilioSayTtsProvider implements TtsProvider {
  private accumulated = '';
  private interrupted = false;

  async synthesise(text: string, _onAudio: AudioCallback): Promise<void> {
    // No streaming audio — just accumulate text
    if (!this.interrupted) {
      this.accumulated += text;
    }
  }

  async flush(): Promise<void> {
    // Nothing to flush — text is ready synchronously
  }

  interrupt(): void {
    this.interrupted = true;
    this.accumulated = '';
  }

  /**
   * Returns the full accumulated text so the call session can inject it
   * into a Twilio <Say> TwiML response.
   * Resets the buffer after returning so the provider is ready for the next turn.
   */
  getAccumulatedText(): string {
    const text = this.accumulated;
    this.accumulated = '';
    this.interrupted = false;
    return text;
  }
}
