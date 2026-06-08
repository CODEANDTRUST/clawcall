/**
 * src/tests/twiml.test.ts
 *
 * Tests for TwiML generation and inbound allowlist enforcement.
 * These are pure-logic tests — no real network calls.
 */

import { describe, it, expect } from 'vitest';

// ─── Allowlist logic (extracted from server.ts for testability) ───────────────

type InboundPolicy = 'allowlist' | 'all';

function isCallerAllowed(
  callerNumber: string,
  policy: InboundPolicy,
  allowFrom: string[],
): boolean {
  if (policy === 'all') return true;
  return allowFrom.includes(callerNumber);
}

// ─── TwiML generation (extracted for testability) ─────────────────────────────

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface TwimlOptions {
  callerNumber: string;
  toNumber: string;
  greeting?: string;
  publicUrl: string;
}

function buildVoiceTwiml(opts: TwimlOptions): string {
  const wsUrl = opts.publicUrl.replace(/^https?/, 'wss') + '/twilio/stream';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    ...(opts.greeting ? [`  <Say voice="Polly.Joanna">${escapeXml(opts.greeting)}</Say>`] : []),
    '  <Connect>',
    `    <Stream url="${wsUrl}">`,
    `      <Parameter name="callerNumber" value="${escapeXml(opts.callerNumber)}"/>`,
    `      <Parameter name="toNumber" value="${escapeXml(opts.toNumber)}"/>`,
    '    </Stream>',
    '  </Connect>',
    '</Response>',
  ].join('\n');
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Allowlist enforcement', () => {
  const allowFrom = ['+18432965626', '+18005551234'];

  it('allows a number that is in the allowlist', () => {
    expect(isCallerAllowed('+18432965626', 'allowlist', allowFrom)).toBe(true);
  });

  it('blocks a number that is NOT in the allowlist', () => {
    expect(isCallerAllowed('+19995550000', 'allowlist', allowFrom)).toBe(false);
  });

  it('allows any number when policy is "all"', () => {
    expect(isCallerAllowed('+19995550000', 'all', [])).toBe(true);
  });

  it('blocks any number when policy is "allowlist" and list is empty', () => {
    expect(isCallerAllowed('+18432965626', 'allowlist', [])).toBe(false);
  });
});

describe('TwiML generation', () => {
  const baseOpts: TwimlOptions = {
    callerNumber: '+18432965626',
    toNumber: '+18005551234',
    publicUrl: 'https://clawcall.example.com',
  };

  it('produces valid XML with a Connect/Stream element', () => {
    const xml = buildVoiceTwiml(baseOpts);
    expect(xml).toContain('<?xml version="1.0"');
    expect(xml).toContain('<Connect>');
    expect(xml).toContain('<Stream url=');
    expect(xml).toContain('</Response>');
  });

  it('uses wss:// for the stream URL when publicUrl is https://', () => {
    const xml = buildVoiceTwiml(baseOpts);
    expect(xml).toContain('wss://clawcall.example.com/twilio/stream');
  });

  it('embeds callerNumber and toNumber as Stream Parameters', () => {
    const xml = buildVoiceTwiml(baseOpts);
    expect(xml).toContain('name="callerNumber" value="+18432965626"');
    expect(xml).toContain('name="toNumber" value="+18005551234"');
  });

  it('includes a <Say> element when a greeting is provided', () => {
    const xml = buildVoiceTwiml({ ...baseOpts, greeting: 'Hello from Acme.' });
    expect(xml).toContain('<Say voice="Polly.Joanna">Hello from Acme.</Say>');
  });

  it('omits the <Say> element when no greeting is provided', () => {
    const xml = buildVoiceTwiml(baseOpts);
    expect(xml).not.toContain('<Say');
  });

  it('XML-escapes special characters in the greeting', () => {
    const xml = buildVoiceTwiml({ ...baseOpts, greeting: 'Hello & <welcome>' });
    expect(xml).toContain('Hello &amp; &lt;welcome&gt;');
    expect(xml).not.toContain('<welcome>');
  });

  it('XML-escapes special characters in caller number', () => {
    // Pathological case: attacker-supplied From header with XML special chars
    const xml = buildVoiceTwiml({ ...baseOpts, callerNumber: '"><script>alert(1)</script>' });
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('&quot;&gt;&lt;script&gt;');
  });
});
