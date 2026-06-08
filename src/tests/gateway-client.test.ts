/**
 * src/tests/gateway-client.test.ts
 *
 * Tests for GatewayClient request shaping and response routing.
 * Uses a mock WebSocket server (no real gateway needed).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { GatewayClient } from '../gateway/client.js';

// ─── Mock gateway server helpers ──────────────────────────────────────────────

/**
 * Starts a minimal mock WebSocket server that simulates the OpenClaw gateway
 * handshake and responds to chat.send with a streaming text reply.
 *
 * @param captureInbound  If provided, every message the CLIENT sends to the
 *                        server is pushed here — useful for asserting on the
 *                        outbound request shape without relying on the debug
 *                        callback (which only sees inbound gateway events).
 */
function startMockGateway(port: number, opts?: {
  rejectConnect?: boolean;
  streamReply?: string;
  rejectTurn?: boolean;
  captureInbound?: Record<string, unknown>[];
}) {
  const wss = new WebSocketServer({ port });

  wss.on('connection', (ws) => {
    // Step 1: send challenge
    ws.send(JSON.stringify({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: 'test-nonce', ts: Date.now() },
    }));

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;

      // Capture every inbound (client→server) message if requested
      if (opts?.captureInbound) {
        opts.captureInbound.push(msg);
      }

      if (msg['method'] === 'connect') {
        if (opts?.rejectConnect) {
          ws.send(JSON.stringify({
            type: 'res',
            id: msg['id'],
            ok: false,
            error: { code: 'AUTH_FAILED', message: 'Bad token' },
          }));
          return;
        }
        // Acknowledge connect with hello-ok
        ws.send(JSON.stringify({
          type: 'res',
          id: msg['id'],
          ok: true,
          payload: {
            type: 'hello-ok',
            protocol: 4,
            server: { version: '1.0.0', connId: 'test' },
            features: { methods: ['chat.send'], events: ['chat'] },
            auth: { role: 'operator', scopes: [], deviceToken: 'tok' },
            policy: { maxPayload: 26214400, maxBufferedBytes: 52428800, tickIntervalMs: 15000 },
          },
        }));
        return;
      }

      if (msg['method'] === 'chat.send') {
        if (opts?.rejectTurn) {
          ws.send(JSON.stringify({
            type: 'res',
            id: msg['id'],
            ok: false,
            error: { code: 'AGENT_ERROR', message: 'Agent unavailable' },
          }));
          return;
        }

        const idempotencyKey = msg['idempotencyKey'] as string;
        const reply = opts?.streamReply ?? 'Hello from the agent!';

        // Ack
        ws.send(JSON.stringify({
          type: 'res',
          id: msg['id'],
          ok: true,
          payload: { runId: 'run-1', status: 'accepted' },
        }));

        // Stream two delta chunks then send done
        const words = reply.split(' ');
        const mid = Math.floor(words.length / 2);
        const chunk1 = words.slice(0, mid).join(' ') + ' ';
        const chunk2 = words.slice(mid).join(' ');

        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'event',
            event: 'chat',
            payload: { deltaText: chunk1, idempotencyKey },
          }));
        }, 10);

        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'event',
            event: 'chat',
            payload: { deltaText: chunk2, idempotencyKey },
          }));
        }, 20);

        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'event',
            event: 'chat',
            payload: {
              status: 'done',
              idempotencyKey,
              message: { content: reply },
            },
          }));
        }, 30);
      }
    });
  });

  return wss;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GatewayClient', () => {
  let wss: WebSocketServer;
  let client: GatewayClient;
  const PORT = 19876;

  beforeEach(() => {
    client = new GatewayClient({
      gatewayUrl: `ws://127.0.0.1:${PORT}`,
      token: 'test-token',
      agentId: 'main',
    });
  });

  afterEach(async () => {
    client.close();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  });

  it('completes the handshake and resolves connect()', async () => {
    wss = startMockGateway(PORT);
    await expect(client.connect()).resolves.toBeUndefined();
  });

  it('rejects connect() when the gateway returns an auth error', async () => {
    wss = startMockGateway(PORT, { rejectConnect: true });
    await expect(client.connect()).rejects.toThrow(/connect rejected/);
  });

  it('agentTurn() returns the full agent reply', async () => {
    const reply = 'The agent replied with this.';
    wss = startMockGateway(PORT, { streamReply: reply });
    await client.connect();

    const result = await client.agentTurn('session-key', 'Hello', () => {});
    expect(result).toBe(reply);
  });

  it('agentTurn() calls onDelta for each streaming chunk', async () => {
    const reply = 'Hello world from agent';
    wss = startMockGateway(PORT, { streamReply: reply });
    await client.connect();

    const deltas: string[] = [];
    await client.agentTurn('session-key', 'Hello', (chunk) => deltas.push(chunk));

    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.join('')).toBe(reply);
  });

  it('sends chat.send with correct sessionKey and text fields', async () => {
    // Capture messages that the CLIENT sends to the server (outbound frames).
    // The debug callback only fires for inbound gateway events, so we capture
    // at the server side instead.
    const captureInbound: Record<string, unknown>[] = [];

    client = new GatewayClient({
      gatewayUrl: `ws://127.0.0.1:${PORT}`,
      token: 'test-token',
      agentId: 'test-agent',
    });

    wss = startMockGateway(PORT, { streamReply: 'ok', captureInbound });
    await client.connect();
    await client.agentTurn('caller:+18005551234', 'What time is it?', () => {});

    // Find the chat.send request among messages the server received
    const sendReq = captureInbound.find(m => m['method'] === 'chat.send');
    expect(sendReq).toBeDefined();
    const params = sendReq?.['params'] as Record<string, unknown>;
    expect(params?.['sessionKey']).toBe('caller:+18005551234');
    expect(params?.['text']).toBe('What time is it?');
    expect(params?.['agentId']).toBe('test-agent');
  });

  it('is safe to call close() before connect()', () => {
    wss = startMockGateway(PORT);
    // Should not throw
    expect(() => client.close()).not.toThrow();
  });
});
