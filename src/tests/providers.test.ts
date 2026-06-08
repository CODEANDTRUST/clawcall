/**
 * src/tests/providers.test.ts
 *
 * Tests for provider selection logic and keyless fallback behaviour.
 * Uses the null/twilio-say providers (no external API calls).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NullSttProvider } from '../stt/null.js';
import { TwilioSayTtsProvider } from '../tts/twilio-say.js';

// ─── NullSttProvider ──────────────────────────────────────────────────────────

describe('NullSttProvider', () => {
  it('starts without throwing', async () => {
    const provider = new NullSttProvider();
    await expect(provider.start(() => {})).resolves.toBeUndefined();
    await provider.stop();
  });

  it('emits a canned final transcript after receiving audio', async () => {
    vi.useFakeTimers();
    const provider = new NullSttProvider();
    const received: Array<{ text: string; isFinal: boolean }> = [];

    await provider.start((e) => received.push(e));

    // Send a fake audio chunk
    provider.sendAudio(Buffer.alloc(160, 0));

    // Advance past the 2000ms silence threshold
    await vi.advanceTimersByTimeAsync(2500);

    expect(received).toHaveLength(1);
    expect(received[0]!.isFinal).toBe(true);
    expect(received[0]!.text).toBeTruthy();

    await provider.stop();
    vi.useRealTimers();
  });

  it('resets the silence timer on each audio chunk', async () => {
    vi.useFakeTimers();
    const provider = new NullSttProvider();
    const received: Array<{ text: string }> = [];

    await provider.start((e) => received.push(e));

    // Send audio chunks 500ms apart — each resets the 2000ms timer
    provider.sendAudio(Buffer.alloc(160, 0));
    await vi.advanceTimersByTimeAsync(500);
    provider.sendAudio(Buffer.alloc(160, 0));
    await vi.advanceTimersByTimeAsync(500);

    // Timer not yet expired (only 500ms since last chunk)
    expect(received).toHaveLength(0);

    // Now let the full 2000ms elapse
    await vi.advanceTimersByTimeAsync(2000);
    expect(received).toHaveLength(1);

    await provider.stop();
    vi.useRealTimers();
  });

  it('does not emit after stop()', async () => {
    vi.useFakeTimers();
    const provider = new NullSttProvider();
    const received: Array<{ text: string }> = [];

    await provider.start((e) => received.push(e));
    provider.sendAudio(Buffer.alloc(160, 0));
    await provider.stop(); // clears the timer

    await vi.advanceTimersByTimeAsync(5000);
    expect(received).toHaveLength(0);

    vi.useRealTimers();
  });
});

// ─── TwilioSayTtsProvider ─────────────────────────────────────────────────────

describe('TwilioSayTtsProvider', () => {
  let provider: TwilioSayTtsProvider;

  beforeEach(() => {
    provider = new TwilioSayTtsProvider();
  });

  it('accumulates synthesised text', async () => {
    await provider.synthesise('Hello ', () => {});
    await provider.synthesise('world.', () => {});
    await provider.flush();
    expect(provider.getAccumulatedText()).toBe('Hello world.');
  });

  it('resets the buffer after getAccumulatedText()', async () => {
    await provider.synthesise('First call.', () => {});
    provider.getAccumulatedText(); // consume
    expect(provider.getAccumulatedText()).toBe('');
  });

  it('discards text after interrupt()', async () => {
    await provider.synthesise('Before interrupt. ', () => {});
    provider.interrupt();
    await provider.synthesise('After interrupt.', () => {});
    expect(provider.getAccumulatedText()).toBe('');
  });

  it('never calls onAudio (no audio produced — Twilio synthesises server-side)', async () => {
    const onAudio = vi.fn();
    await provider.synthesise('Hello world.', onAudio);
    await provider.flush();
    expect(onAudio).not.toHaveBeenCalled();
  });
});
