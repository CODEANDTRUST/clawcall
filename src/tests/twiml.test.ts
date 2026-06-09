/**
 * src/tests/twiml.test.ts
 *
 * Tests for TwiML generation and inbound allowlist enforcement — voice AND SMS.
 * These are pure-logic tests — no real network calls.
 */

import { describe, it, expect, vi } from 'vitest';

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

// ─── SMS TwiML helpers (mirrors the logic in server.ts POST /twilio/sms) ──────

/** Builds the TwiML reply for a successful SMS agent response. */
function buildSmsReplyTwiml(agentReply: string): string {
  const SMS_MAX_CHARS = 1600;
  const truncated = agentReply.length > SMS_MAX_CHARS
    ? agentReply.slice(0, SMS_MAX_CHARS - 1) + '…'
    : agentReply;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    `  <Message>${escapeXml(truncated)}</Message>`,
    '</Response>',
  ].join('\n');
}

/** Empty TwiML response — returned for blocked senders (no error exposed). */
const SMS_BLOCKED_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

// ─── Mock GatewayClient — minimal stand-in for SMS route tests ────────────────

function makeMockGateway(reply: string, shouldThrow = false) {
  return {
    agentTurn: vi.fn(async (_sessionKey: string, _text: string, _onDelta: () => void) => {
      if (shouldThrow) throw new Error('gateway unavailable');
      return reply;
    }),
  };
}

// ─── SMS-specific test helpers (pure logic extracted from server.ts) ──────────

/**
 * Simulates the core SMS handler logic without standing up a real Fastify
 * server — tests the decision tree (sig check → allowlist → gateway → TwiML).
 */
async function handleSmsRequest(opts: {
  senderNumber: string;
  toNumber: string;
  messageBody: string;
  skipSig: boolean;
  sigValid: boolean;
  policy: InboundPolicy;
  allowFrom: string[];
  smsEnabled: boolean;
  gateway: { agentTurn: ReturnType<typeof vi.fn> };
  sessionScope?: 'per-caller' | 'shared';
}): Promise<{ status: number; body: string }> {
  if (!opts.smsEnabled) return { status: 404, body: 'Not found' };

  // Signature check
  if (!opts.skipSig && !opts.sigValid) {
    return { status: 403, body: 'Forbidden' };
  }

  // Allowlist
  if (!isCallerAllowed(opts.senderNumber, opts.policy, opts.allowFrom)) {
    return { status: 200, body: SMS_BLOCKED_TWIML };
  }

  // Session key
  const sessionKey = (opts.sessionScope ?? 'per-caller') === 'per-caller'
    ? `clawcall:${opts.senderNumber}`
    : 'clawcall:shared';

  // Gateway
  let agentReply: string;
  try {
    agentReply = await opts.gateway.agentTurn(sessionKey, opts.messageBody, () => {});
  } catch {
    agentReply = "I'm sorry, I encountered an error processing your message. Please try again.";
  }

  return { status: 200, body: buildSmsReplyTwiml(agentReply) };
}

// ─── SMS Tests ────────────────────────────────────────────────────────────────

describe('SMS TwiML reply generation', () => {
  it('produces a valid XML <Message> element with the agent reply', () => {
    const xml = buildSmsReplyTwiml('Hello from your agent!');
    expect(xml).toContain('<?xml version="1.0"');
    expect(xml).toContain('<Message>Hello from your agent!</Message>');
    expect(xml).toContain('</Response>');
  });

  it('XML-escapes special characters in the agent reply', () => {
    const xml = buildSmsReplyTwiml('Use <bold> & "quotes"');
    expect(xml).toContain('&lt;bold&gt; &amp; &quot;quotes&quot;');
    expect(xml).not.toContain('<bold>');
  });

  it('truncates agent reply at 1600 characters with an ellipsis', () => {
    const longReply = 'a'.repeat(1601);
    const xml = buildSmsReplyTwiml(longReply);
    // The <Message> content should be exactly 1600 chars: 1599 'a' + ellipsis
    expect(xml).toContain('aaa…');
    // Full reply must NOT appear
    expect(xml).not.toContain('a'.repeat(1601));
  });

  it('does NOT truncate a reply that is exactly 1600 characters', () => {
    const exactReply = 'b'.repeat(1600);
    const xml = buildSmsReplyTwiml(exactReply);
    expect(xml).toContain('b'.repeat(1600));
    expect(xml).not.toContain('…');
  });
});

describe('SMS allowlist enforcement', () => {
  const allowFrom = ['+18432965626', '+18005551234'];
  const baseGw = makeMockGateway('hi');

  const baseOpts = {
    toNumber: '+18438846222',
    messageBody: 'Hello agent',
    skipSig: true,
    sigValid: true,
    policy: 'allowlist' as InboundPolicy,
    allowFrom,
    smsEnabled: true,
    gateway: baseGw,
  };

  it('routes an allowed sender through the gateway and returns a TwiML reply', async () => {
    const result = await handleSmsRequest({ ...baseOpts, senderNumber: '+18432965626' });
    expect(result.status).toBe(200);
    expect(result.body).toContain('<Message>');
    expect(baseGw.agentTurn).toHaveBeenCalledOnce();
  });

  it('returns empty TwiML (no message) for a blocked sender', async () => {
    const result = await handleSmsRequest({ ...baseOpts, senderNumber: '+19995550000' });
    expect(result.status).toBe(200);
    expect(result.body).toBe(SMS_BLOCKED_TWIML);
    expect(result.body).not.toContain('<Message>');
  });

  it('allows any sender when policy is "all"', async () => {
    const gw = makeMockGateway('open reply');
    const result = await handleSmsRequest({
      ...baseOpts,
      senderNumber: '+19995550000',
      policy: 'all',
      allowFrom: [],
      gateway: gw,
    });
    expect(result.status).toBe(200);
    expect(result.body).toContain('<Message>');
    expect(gw.agentTurn).toHaveBeenCalledOnce();
  });

  it('blocks any sender when policy is "allowlist" and list is empty', async () => {
    const result = await handleSmsRequest({ ...baseOpts, allowFrom: [], senderNumber: '+18432965626' });
    expect(result.body).toBe(SMS_BLOCKED_TWIML);
  });
});

describe('SMS signature handling', () => {
  const baseOpts = {
    senderNumber: '+18432965626',
    toNumber: '+18438846222',
    messageBody: 'test',
    policy: 'all' as InboundPolicy,
    allowFrom: [],
    smsEnabled: true,
    gateway: makeMockGateway('ok'),
  };

  it('returns 403 when signature is invalid and SKIP_TWILIO_SIG is false', async () => {
    const result = await handleSmsRequest({ ...baseOpts, skipSig: false, sigValid: false });
    expect(result.status).toBe(403);
  });

  it('accepts the request when signature is valid', async () => {
    const result = await handleSmsRequest({ ...baseOpts, skipSig: false, sigValid: true });
    expect(result.status).toBe(200);
    expect(result.body).toContain('<Message>');
  });

  it('bypasses signature check when SKIP_TWILIO_SIG is true (dev mode)', async () => {
    // Even with sigValid: false, skipSig: true should allow through
    const result = await handleSmsRequest({ ...baseOpts, skipSig: true, sigValid: false });
    expect(result.status).toBe(200);
  });

  it('returns 404 when smsEnabled is false', async () => {
    const result = await handleSmsRequest({ ...baseOpts, skipSig: true, sigValid: true, smsEnabled: false });
    expect(result.status).toBe(404);
  });
});

describe('SMS gateway routing', () => {
  const allowFrom = ['+18432965626'];

  it('passes the message body and correct session key to agentTurn', async () => {
    const gw = makeMockGateway('agent response');
    await handleSmsRequest({
      senderNumber: '+18432965626',
      toNumber: '+18438846222',
      messageBody: 'What time is it?',
      skipSig: true,
      sigValid: true,
      policy: 'allowlist',
      allowFrom,
      smsEnabled: true,
      gateway: gw,
      sessionScope: 'per-caller',
    });
    expect(gw.agentTurn).toHaveBeenCalledWith(
      'clawcall:+18432965626',
      'What time is it?',
      expect.any(Function),
    );
  });

  it('uses a shared session key when sessionScope is "shared"', async () => {
    const gw = makeMockGateway('shared reply');
    await handleSmsRequest({
      senderNumber: '+18432965626',
      toNumber: '+18438846222',
      messageBody: 'Hello',
      skipSig: true,
      sigValid: true,
      policy: 'allowlist',
      allowFrom,
      smsEnabled: true,
      gateway: gw,
      sessionScope: 'shared',
    });
    expect(gw.agentTurn).toHaveBeenCalledWith('clawcall:shared', 'Hello', expect.any(Function));
  });

  it('returns an error TwiML message when the gateway throws', async () => {
    const gw = makeMockGateway('', true /* shouldThrow */);
    const result = await handleSmsRequest({
      senderNumber: '+18432965626',
      toNumber: '+18438846222',
      messageBody: 'Hello',
      skipSig: true,
      sigValid: true,
      policy: 'allowlist',
      allowFrom,
      smsEnabled: true,
      gateway: gw,
    });
    expect(result.status).toBe(200);
    expect(result.body).toContain('<Message>');
    expect(result.body).toContain('encountered an error');
  });

  it('includes the agent reply text inside the <Message> element', async () => {
    const gw = makeMockGateway('The current time is 3:45 PM.');
    const result = await handleSmsRequest({
      senderNumber: '+18432965626',
      toNumber: '+18438846222',
      messageBody: 'What time?',
      skipSig: true,
      sigValid: true,
      policy: 'allowlist',
      allowFrom,
      smsEnabled: true,
      gateway: gw,
    });
    expect(result.body).toContain('The current time is 3:45 PM.');
  });
});
