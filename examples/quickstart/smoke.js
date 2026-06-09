#!/usr/bin/env node
/**
 * examples/quickstart/smoke.js
 *
 * Boots clawcall in keyless dev mode and hits /health to verify the server
 * starts and responds. No Twilio / Deepgram / ElevenLabs keys required.
 *
 * This script spins up a tiny mock WebSocket server on a local port to satisfy
 * clawcall's gateway connection step, so the server reaches the "listening"
 * state without a real OpenClaw gateway running.
 *
 * Usage (from repo root, after npm run build):
 *   node examples/quickstart/smoke.js
 *
 * Expected output:
 *   [smoke] Mock gateway listening on ws://127.0.0.1:3100
 *   [smoke] Server started on port 3099
 *   [smoke] GET /health → 200 {"status":"ok","activeCalls":0}
 *   [smoke] PASS
 */

'use strict';

const { spawn } = require('child_process');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');

// ─── Ports ────────────────────────────────────────────────────────────────────

const SERVER_PORT = 3099;  // clawcall HTTP port for this smoke run
const GATEWAY_PORT = 3100; // mock gateway WS port

// ─── Mock gateway ─────────────────────────────────────────────────────────────

/**
 * Starts a minimal WebSocket server that mimics the OpenClaw gateway handshake
 * (connect.challenge → hello-ok) so GatewayClient.connect() resolves and the
 * clawcall server proceeds to bind its HTTP port.
 */
function startMockGateway() {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ port: GATEWAY_PORT, host: '127.0.0.1' });
    wss.on('listening', () => {
      console.log(`[smoke] Mock gateway listening on ws://127.0.0.1:${GATEWAY_PORT}`);
      resolve(wss);
    });
    wss.on('error', reject);
    wss.on('connection', (socket) => {
      // Step 1: send the connect.challenge event immediately on connect
      socket.send(JSON.stringify({
        type: 'event',
        event: 'connect.challenge',
        payload: { nonce: 'smoke-nonce', ts: Date.now() },
      }));

      // Step 2: when clawcall replies with the connect req, send hello-ok
      socket.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === 'req' && msg.method === 'connect') {
          socket.send(JSON.stringify({
            type: 'res',
            id: msg.id,
            ok: true,
            payload: { type: 'hello-ok', protocol: 4 },
          }));
        }
      });
    });
  });
}

// ─── Server env ───────────────────────────────────────────────────────────────

const serverEnv = {
  ...process.env,
  PORT: String(SERVER_PORT),
  PUBLIC_URL: `http://localhost:${SERVER_PORT}`,
  TWILIO_ACCOUNT_SID: 'ACsmoketest00000000000000000000000',
  TWILIO_AUTH_TOKEN: 'smoketest_token',
  OPENCLAW_GATEWAY_TOKEN: 'smoketest_gateway_token',
  // Point at our mock gateway
  OPENCLAW_GATEWAY_URL: `ws://127.0.0.1:${GATEWAY_PORT}`,
  STT_PROVIDER: 'null',
  TTS_PROVIDER: 'twilio-say',
  INBOUND_POLICY: 'all',
  SKIP_TWILIO_SIG: 'true',
  DEBUG: 'false',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getHealth() {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${SERVER_PORT}/health`, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`/health returned HTTP ${res.statusCode}: ${body}`));
        } else {
          resolve({ status: res.statusCode, body: JSON.parse(body) });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('/health timed out')));
  });
}

async function retry(fn, maxAttempts, delayMs) {
  let lastErr;
  for (let i = 0; i < maxAttempts; i++) {
    try { return await fn(); } catch (err) { lastErr = err; }
    await new Promise(r => setTimeout(r, delayMs));
  }
  throw lastErr;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const serverPath = path.resolve(__dirname, '../../dist/server.js');

  if (!fs.existsSync(serverPath)) {
    console.error('[smoke] dist/server.js not found — run `npm run build` first');
    process.exit(1);
  }

  // Start mock gateway first so clawcall can connect
  const wss = await startMockGateway();

  const server = spawn(process.execPath, [serverPath], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverOutput = '';
  server.stdout.on('data', (d) => { serverOutput += d.toString(); });
  server.stderr.on('data', (d) => { serverOutput += d.toString(); });

  let result;
  try {
    // Retry up to ~6 s for the server to bind
    result = await retry(getHealth, 20, 300);
  } catch (err) {
    console.error('[smoke] FAIL — /health did not respond:');
    console.error('  ', err.message);
    console.error('[smoke] Server output:');
    console.error(serverOutput.trim().split('\n').map(l => '  ' + l).join('\n'));
    server.kill();
    wss.close();
    process.exit(1);
  }

  console.log(`[smoke] Server started on port ${SERVER_PORT}`);
  console.log(`[smoke] GET /health → ${result.status} ${JSON.stringify(result.body)}`);

  server.kill();
  wss.close();

  if (result.body && result.body.status === 'ok') {
    console.log('[smoke] PASS');
    process.exit(0);
  } else {
    console.error('[smoke] FAIL — unexpected /health body:', result.body);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('[smoke] Unexpected error:', err);
  process.exit(1);
});
