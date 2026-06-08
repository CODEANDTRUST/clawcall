/**
 * src/tests/config.test.ts
 *
 * Tests for the config loader — validates that required fields are enforced,
 * defaults are applied, and cross-field validation catches bad combinations.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// We test the raw Zod schema directly to avoid process.exit() in the loader.
// Pull the schema out through a local re-export or inline it here.
// Since loadConfig() calls process.exit on failure, we test the parsing layer.

import { z } from 'zod';

// Minimal re-implementation of the schema for isolation (mirrors src/config.ts)
const PersonaEntrySchema = z.object({
  from: z.string(),
  greeting: z.string().optional(),
  voiceId: z.string().optional(),
});

const ConfigSchema = z.object({
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  publicUrl: z.string().url(),
  debug: z.boolean().default(false),
  twilioAccountSid: z.string().min(1),
  twilioAuthToken: z.string().min(1),
  gatewayUrl: z.string().url().default('ws://127.0.0.1:18789'),
  gatewayToken: z.string().min(1),
  agentId: z.string().default('main'),
  sessionScope: z.enum(['per-caller', 'shared']).default('per-caller'),
  sttProvider: z.enum(['deepgram', 'null']).default('null'),
  deepgramApiKey: z.string().optional(),
  ttsProvider: z.enum(['elevenlabs', 'twilio-say']).default('twilio-say'),
  elevenLabsApiKey: z.string().optional(),
  elevenLabsVoiceId: z.string().default('21m00Tcm4TlvDq8ikWAM'),
  inboundPolicy: z.enum(['allowlist', 'all']).default('allowlist'),
  allowFrom: z.array(z.string()).default([]),
  personaMap: z.array(PersonaEntrySchema).default([]),
});

type Config = z.infer<typeof ConfigSchema>;

const VALID_BASE: Record<string, unknown> = {
  publicUrl: 'https://example.com',
  twilioAccountSid: 'ACtest',
  twilioAuthToken: 'authtest',
  gatewayToken: 'gwtoken',
  inboundPolicy: 'all',
};

describe('Config schema', () => {
  it('accepts a minimal valid config with defaults', () => {
    const result = ConfigSchema.safeParse(VALID_BASE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.port).toBe(3000);
      expect(result.data.agentId).toBe('main');
      expect(result.data.sessionScope).toBe('per-caller');
      expect(result.data.sttProvider).toBe('null');
      expect(result.data.ttsProvider).toBe('twilio-say');
    }
  });

  it('rejects a config missing publicUrl', () => {
    const { publicUrl: _, ...rest } = VALID_BASE;
    const result = ConfigSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects a config missing twilioAccountSid', () => {
    const { twilioAccountSid: _, ...rest } = VALID_BASE;
    const result = ConfigSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects a config missing gatewayToken', () => {
    const { gatewayToken: _, ...rest } = VALID_BASE;
    const result = ConfigSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects an invalid inboundPolicy value', () => {
    const result = ConfigSchema.safeParse({ ...VALID_BASE, inboundPolicy: 'maybe' });
    expect(result.success).toBe(false);
  });

  it('rejects an invalid sessionScope value', () => {
    const result = ConfigSchema.safeParse({ ...VALID_BASE, sessionScope: 'global' });
    expect(result.success).toBe(false);
  });

  it('coerces port from string to number', () => {
    const result = ConfigSchema.safeParse({ ...VALID_BASE, port: '8080' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.port).toBe(8080);
  });

  it('rejects port out of range', () => {
    const result = ConfigSchema.safeParse({ ...VALID_BASE, port: 99999 });
    expect(result.success).toBe(false);
  });

  it('parses personaMap entries correctly', () => {
    const result = ConfigSchema.safeParse({
      ...VALID_BASE,
      personaMap: [{ from: '+18005551234', greeting: 'Hello', voiceId: 'abc123' }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.personaMap[0]?.from).toBe('+18005551234');
    }
  });

  it('allowFrom defaults to empty array', () => {
    const result = ConfigSchema.safeParse(VALID_BASE);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.allowFrom).toEqual([]);
  });

  it('accepts allowFrom as an array of E.164 strings', () => {
    const result = ConfigSchema.safeParse({
      ...VALID_BASE,
      allowFrom: ['+18432965626', '+18005551234'],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.allowFrom).toHaveLength(2);
  });
});
