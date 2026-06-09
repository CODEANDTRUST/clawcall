/**
 * src/config.ts
 *
 * Typed configuration loader. Reads environment variables (via dotenv) and
 * validates them with Zod. Fails fast at startup if required fields are absent
 * so runtime errors never surprise us mid-call.
 *
 * Optional config file support: set CLAWCALL_CONFIG_PATH to a JSON file that
 * will be deep-merged over env-derived defaults before Zod validates.
 */

import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';

// ─── Schema ──────────────────────────────────────────────────────────────────

const PersonaEntrySchema = z.object({
  /** The Twilio "To" number this persona applies to (E.164). */
  from: z.string(),
  /** Spoken greeting when the call is answered. */
  greeting: z.string().optional(),
  /** ElevenLabs voice ID override for this number. */
  voiceId: z.string().optional(),
});

const ConfigSchema = z.object({
  // ── Server ────────────────────────────────────────────────────────────────
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  publicUrl: z.string().url('PUBLIC_URL must be a valid URL'),
  debug: z.boolean().default(false),

  // ── Twilio ────────────────────────────────────────────────────────────────
  twilioAccountSid: z.string().min(1, 'TWILIO_ACCOUNT_SID is required'),
  twilioAuthToken: z.string().min(1, 'TWILIO_AUTH_TOKEN is required'),

  // ── OpenClaw Gateway ──────────────────────────────────────────────────────
  /**
   * WebSocket URL of the running OpenClaw gateway.
   * Default: ws://127.0.0.1:18789 (gateway default port).
   *
   * ASSUMPTION: The gateway speaks the documented protocol v4 WebSocket API:
   *   connect → chat.send → streaming "event" frames with deltaText.
   * See src/gateway/client.ts for the full API surface and where to adjust
   * if your gateway version differs.
   */
  gatewayUrl: z.string().url().default('ws://127.0.0.1:18789'),
  gatewayToken: z.string().min(1, 'OPENCLAW_GATEWAY_TOKEN is required'),
  agentId: z.string().default('main'),
  /**
   * 'per-caller' — each unique From number gets its own OpenClaw session key,
   *   so callers have independent memory/context.
   * 'shared'     — all calls share one session (useful for single-user setups).
   */
  sessionScope: z.enum(['per-caller', 'shared']).default('per-caller'),

  // ── STT ───────────────────────────────────────────────────────────────────
  sttProvider: z.enum(['deepgram', 'null']).default('null'),
  deepgramApiKey: z.string().optional(),

  // ── TTS ───────────────────────────────────────────────────────────────────
  ttsProvider: z.enum(['elevenlabs', 'twilio-say']).default('twilio-say'),
  elevenLabsApiKey: z.string().optional(),
  elevenLabsVoiceId: z.string().default('21m00Tcm4TlvDq8ikWAM'),

  // ── Inbound Security ──────────────────────────────────────────────────────
  inboundPolicy: z.enum(['allowlist', 'all']).default('allowlist'),
  /** E.164 numbers allowed to reach the agent when policy is 'allowlist'. */
  allowFrom: z.array(z.string()).default([]),

  // ── SMS ───────────────────────────────────────────────────────────────────
  /**
   * Set to true to enable the POST /twilio/sms webhook.
   * SMS requires no STT or TTS keys — it works in keyless dev mode.
   * The same inbound allowlist (INBOUND_POLICY / ALLOW_FROM) applies to SMS.
   */
  smsEnabled: z.boolean().default(true),

  // ── Per-number Persona Map ────────────────────────────────────────────────
  personaMap: z.array(PersonaEntrySchema).default([]),
});

export type Config = z.infer<typeof ConfigSchema>;
export type PersonaEntry = z.infer<typeof PersonaEntrySchema>;

// ─── Loader ──────────────────────────────────────────────────────────────────

/**
 * Parses ALLOW_FROM env var (comma-separated E.164 list) into an array.
 * Filters out empty strings from trailing commas or blank values.
 */
function parseAllowFrom(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Parses PERSONA_MAP env var (JSON array or single object) into an array.
 * Returns [] on parse failure so a bad env var doesn't crash startup silently —
 * Zod will catch type errors, but we don't want a JSON.parse throw here.
 */
function parsePersonaMap(raw: string | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    console.warn('[clawcall] Warning: PERSONA_MAP is not valid JSON — ignoring');
    return [];
  }
}

/**
 * Loads configuration from environment + optional JSON config file.
 * Call once at startup; the returned Config object is immutable.
 */
export function loadConfig(): Config {
  // Load .env if present (no-op in production where env is injected directly)
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('dotenv').config();
  } catch {
    // dotenv is a dev dependency; in production the env is pre-set
  }

  const env = process.env;

  // Build raw object from environment
  const raw: Record<string, unknown> = {
    port: env['PORT'],
    publicUrl: env['PUBLIC_URL'],
    debug: env['DEBUG'] === 'true',
    twilioAccountSid: env['TWILIO_ACCOUNT_SID'],
    twilioAuthToken: env['TWILIO_AUTH_TOKEN'],
    gatewayUrl: env['OPENCLAW_GATEWAY_URL'],
    gatewayToken: env['OPENCLAW_GATEWAY_TOKEN'],
    agentId: env['OPENCLAW_AGENT_ID'],
    sessionScope: env['OPENCLAW_SESSION_SCOPE'],
    sttProvider: env['STT_PROVIDER'],
    deepgramApiKey: env['DEEPGRAM_API_KEY'],
    ttsProvider: env['TTS_PROVIDER'],
    elevenLabsApiKey: env['ELEVENLABS_API_KEY'],
    elevenLabsVoiceId: env['ELEVENLABS_VOICE_ID'],
    inboundPolicy: env['INBOUND_POLICY'],
    allowFrom: parseAllowFrom(env['ALLOW_FROM']),
    smsEnabled: env['SMS_ENABLED'] !== 'false', // default true; set SMS_ENABLED=false to disable
    personaMap: parsePersonaMap(env['PERSONA_MAP']),
  };

  // Merge optional JSON config file on top (config file wins over env defaults,
  // but env wins over config file for explicit env-set values)
  const configFilePath = env['CLAWCALL_CONFIG_PATH'];
  if (configFilePath) {
    try {
      const fileRaw = JSON.parse(fs.readFileSync(path.resolve(configFilePath), 'utf8'));
      Object.assign(raw, fileRaw);
      // Re-apply explicit env overrides after merge so env always wins
      if (env['PORT']) raw['port'] = env['PORT'];
      if (env['OPENCLAW_GATEWAY_TOKEN']) raw['gatewayToken'] = env['OPENCLAW_GATEWAY_TOKEN'];
    } catch (err) {
      console.warn(`[clawcall] Warning: Could not read config file ${configFilePath}:`, err);
    }
  }

  // Strip undefined values so Zod defaults kick in properly
  Object.keys(raw).forEach(k => raw[k] === undefined && delete raw[k]);

  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    console.error('[clawcall] Configuration error:');
    result.error.issues.forEach(issue => {
      console.error(`  ${issue.path.join('.')}: ${issue.message}`);
    });
    process.exit(1);
  }

  // Cross-field validations that Zod alone can't express cleanly
  const cfg = result.data;

  if (cfg.sttProvider === 'deepgram' && !cfg.deepgramApiKey) {
    console.error('[clawcall] DEEPGRAM_API_KEY is required when STT_PROVIDER=deepgram');
    process.exit(1);
  }
  if (cfg.ttsProvider === 'elevenlabs' && !cfg.elevenLabsApiKey) {
    console.error('[clawcall] ELEVENLABS_API_KEY is required when TTS_PROVIDER=elevenlabs');
    process.exit(1);
  }
  if (cfg.inboundPolicy === 'allowlist' && cfg.allowFrom.length === 0) {
    console.error('[clawcall] ALLOW_FROM must have at least one number when INBOUND_POLICY=allowlist');
    process.exit(1);
  }

  return cfg;
}

// Singleton — loaded once and exported for the lifetime of the process
let _config: Config | null = null;
export function getConfig(): Config {
  if (!_config) _config = loadConfig();
  return _config;
}
