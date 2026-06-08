/**
 * src/gateway/client.ts
 *
 * OpenClaw GatewayClient — the core of the #71262 fix.
 *
 * WHY THIS EXISTS
 * ───────────────
 * The native @openclaw/voice-call plugin and community bridges (clawphone,
 * deepclaw) bolt a side LLM onto the audio stream, bypassing the gateway
 * entirely. That means gateway TOOLS (calendar, memory, send-message, etc.)
 * are unavailable during the call — documented in openclaw/openclaw#71262.
 *
 * clawcall routes each caller utterance through the gateway's normal agent
 * turn (chat.send over WebSocket, protocol v4). The gateway runs its full
 * tool-calling loop server-side and streams the text reply back. We then
 * synthesise that reply to speech and send it to the caller. Tools work.
 *
 * GATEWAY API SURFACE TARGETED
 * ────────────────────────────
 * Based on: https://docs.openclaw.ai/gateway/protocol
 * Gateway binds to 127.0.0.1:18789 by default.
 * Transport: WebSocket, JSON text frames, protocol v4.
 *
 * Handshake sequence:
 *   1. Server sends: {type:"event", event:"connect.challenge", payload:{nonce, ts}}
 *   2. Client sends: {type:"req", id, method:"connect", params:{minProtocol:4,
 *        maxProtocol:4, client:{id,version,platform,mode}, role:"operator",
 *        scopes:["operator.read","operator.write"], auth:{token}}}
 *      NOTE: The full protocol requires a device signature (Ed25519 over the
 *      nonce). For an operator-mode service client the gateway accepts a bare
 *      token without a device keypair when auth.mode is 'token' — we rely on
 *      that simpler path. If your gateway requires device signatures, set
 *      OPENCLAW_GATEWAY_TOKEN and point the gateway at a trusted-proxy config.
 *   3. Server sends: {type:"res", id, ok:true, payload:{type:"hello-ok", ...}}
 *
 * Agent turn:
 *   Client sends: {type:"req", id, method:"chat.send",
 *                  params:{sessionKey, text, agentId}, idempotencyKey}
 *   Server acks:  {type:"res", id, ok:true, payload:{runId, status:"accepted"}}
 *   Server streams: {type:"event", event:"chat", payload:{deltaText, ...}}
 *   Server final:   {type:"event", event:"chat",
 *                    payload:{status:"done", message:{content}}}
 *
 * ASSUMPTION: The gateway's chat.send method streams delta events with
 * payload.deltaText (string) and terminates with payload.status === 'done'.
 * If your version uses a different field name, update DELTA_TEXT_FIELD and
 * DONE_STATUS_VALUE below.
 */

import WebSocket from 'ws';
import { v4 as uuidv4 } from 'uuid';

// ─── Tuning constants (adjust if your gateway version differs) ───────────────

/** Field in the streaming event payload that carries incremental text. */
const DELTA_TEXT_FIELD = 'deltaText';

/** Value of payload.status that signals the agent turn is complete. */
const DONE_STATUS_VALUE = 'done';

/** How long to wait for the initial connect.challenge before aborting. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How long an idle agent turn may run before we time out. */
const TURN_TIMEOUT_MS = 30_000;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface GatewayClientOptions {
  /** WebSocket URL, e.g. ws://127.0.0.1:18789 */
  gatewayUrl: string;
  /** Bearer token from openclaw.json gateway.auth.token */
  token: string;
  /** Agent ID to route turns to. */
  agentId: string;
  /** Optional: called with raw gateway events for debug logging. */
  onDebugEvent?: (event: unknown) => void;
}

/**
 * Callback type for incremental text chunks streamed back from the agent.
 * Implementors should synthesise and stream these to the caller in real time.
 */
export type DeltaCallback = (chunk: string) => void;

// ─── Internal message shapes ─────────────────────────────────────────────────

interface GwRequest {
  type: 'req';
  id: string;
  method: string;
  params: Record<string, unknown>;
  idempotencyKey?: string;
}

interface GwResponse {
  type: 'res';
  id: string;
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: { code: string; message: string };
}

interface GwEvent {
  type: 'event';
  event: string;
  payload?: Record<string, unknown>;
  seq?: number;
}

type GwMessage = GwRequest | GwResponse | GwEvent;

// ─── GatewayClient ───────────────────────────────────────────────────────────

/**
 * A persistent WebSocket connection to the OpenClaw gateway.
 * One instance is shared across all concurrent call sessions (the gateway
 * supports multiplexed turns via the idempotencyKey/runId model).
 *
 * Usage:
 *   const gw = new GatewayClient(opts);
 *   await gw.connect();
 *   const reply = await gw.agentTurn(sessionKey, "Hello!", onDelta);
 *   gw.close();
 */
export class GatewayClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private readonly opts: GatewayClientOptions;

  /** Pending req→res promises keyed by request id. */
  private pendingRequests = new Map<string, {
    resolve: (payload: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }>();

  /**
   * Active agent turns keyed by idempotencyKey.
   * Each turn accumulates delta text and resolves when status=done arrives.
   */
  private activeTurns = new Map<string, {
    onDelta: DeltaCallback;
    resolve: (fullText: string) => void;
    reject: (err: Error) => void;
    accumulated: string;
  }>();

  constructor(opts: GatewayClientOptions) {
    this.opts = opts;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Establishes and authenticates the WebSocket connection.
   * Must be called before agentTurn().
   * Re-entrant: calling connect() on an already-connected client is a no-op.
   */
  async connect(): Promise<void> {
    if (this.connected) return;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`[gateway] connect timeout after ${CONNECT_TIMEOUT_MS}ms`));
        this.ws?.terminate();
      }, CONNECT_TIMEOUT_MS);

      const ws = new WebSocket(this.opts.gatewayUrl);
      this.ws = ws;

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      ws.on('message', async (raw) => {
        let msg: GwMessage;
        try {
          msg = JSON.parse(raw.toString()) as GwMessage;
        } catch {
          return; // ignore non-JSON frames
        }

        this.opts.onDebugEvent?.(msg);

        // Step 1: server sends the challenge nonce
        if (msg.type === 'event' && msg.event === 'connect.challenge') {
          // Send the connect request using token auth (no device signature
          // required in token mode — see module-level ASSUMPTION comment)
          const req: GwRequest = {
            type: 'req',
            id: uuidv4(),
            method: 'connect',
            params: {
              minProtocol: 4,
              maxProtocol: 4,
              client: {
                id: 'clawcall',
                version: '0.1.0',
                platform: 'server',
                mode: 'operator',
              },
              role: 'operator',
              scopes: ['operator.read', 'operator.write'],
              auth: { token: this.opts.token },
            },
          };
          ws.send(JSON.stringify(req));
          return;
        }

        // Step 2: server acknowledges the connect
        if (msg.type === 'res' && (msg as GwResponse).payload?.['type'] === 'hello-ok') {
          this.connected = true;
          clearTimeout(timer);
          resolve();
          return;
        }

        // Step 3: connect rejected
        if (msg.type === 'res' && !(msg as GwResponse).ok) {
          clearTimeout(timer);
          const err = (msg as GwResponse).error;
          reject(new Error(`[gateway] connect rejected: ${err?.code} — ${err?.message}`));
          return;
        }

        // Ongoing: route to the appropriate handler
        this.handleMessage(msg);
      });

      ws.on('close', () => {
        this.connected = false;
        // Reject any in-flight turns so callers don't hang
        const err = new Error('[gateway] WebSocket closed unexpectedly');
        this.pendingRequests.forEach(p => p.reject(err));
        this.activeTurns.forEach(t => t.reject(err));
        this.pendingRequests.clear();
        this.activeTurns.clear();
      });
    });
  }

  /**
   * Sends a caller utterance to the OpenClaw agent and streams the reply.
   *
   * @param sessionKey  Opaque string identifying the conversation context.
   *                    Use the caller's E.164 number for per-caller isolation.
   * @param text        The transcribed caller utterance.
   * @param onDelta     Called with each incremental text chunk as the agent
   *                    streams its reply. Use this to pipe text to TTS in real
   *                    time rather than waiting for the full response.
   * @returns           The complete agent reply (all deltas concatenated).
   */
  async agentTurn(
    sessionKey: string,
    text: string,
    onDelta: DeltaCallback,
  ): Promise<string> {
    if (!this.connected || !this.ws) {
      throw new Error('[gateway] Not connected — call connect() first');
    }

    const turnKey = uuidv4(); // idempotency key for this specific turn

    return new Promise((resolve, reject) => {
      // Register the active turn so incoming events can find it
      this.activeTurns.set(turnKey, {
        onDelta,
        resolve,
        reject,
        accumulated: '',
      });

      // Safety timeout: if no done event arrives, clean up and reject
      const timer = setTimeout(() => {
        this.activeTurns.delete(turnKey);
        reject(new Error(`[gateway] agent turn timed out after ${TURN_TIMEOUT_MS}ms`));
      }, TURN_TIMEOUT_MS);

      // Wrap resolve/reject to also clear the timeout
      const originalResolve = resolve;
      const originalReject = reject;
      this.activeTurns.set(turnKey, {
        onDelta,
        resolve: (text) => { clearTimeout(timer); originalResolve(text); },
        reject: (err) => { clearTimeout(timer); originalReject(err); },
        accumulated: '',
      });

      // Send the agent turn request
      const req: GwRequest = {
        type: 'req',
        id: uuidv4(),
        method: 'chat.send',
        params: {
          sessionKey,
          text,
          agentId: this.opts.agentId,
        },
        idempotencyKey: turnKey,
      };
      this.ws!.send(JSON.stringify(req));
    });
  }

  /** Gracefully closes the gateway connection. */
  close(): void {
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }

  // ── Internal ───────────────────────────────────────────────────────────────

  /**
   * Routes incoming gateway messages to the correct pending turn or request.
   * Handles both streaming delta events and the final done event.
   */
  private handleMessage(msg: GwMessage): void {
    // Response to a req — resolve the pending promise
    if (msg.type === 'res') {
      const res = msg as GwResponse;
      const pending = this.pendingRequests.get(res.id);
      if (pending) {
        this.pendingRequests.delete(res.id);
        if (res.ok && res.payload) {
          pending.resolve(res.payload);
        } else {
          pending.reject(new Error(
            `[gateway] request ${res.id} failed: ${res.error?.message ?? 'unknown'}`,
          ));
        }
      }
      return;
    }

    // Streaming event from an agent turn
    if (msg.type === 'event' && msg.event === 'chat') {
      const payload = (msg as GwEvent).payload ?? {};
      const idempotencyKey = payload['idempotencyKey'] as string | undefined;

      // Find the turn by idempotency key, or fall back to the only active turn
      // (the gateway may not echo the key on every delta frame)
      let turn = idempotencyKey ? this.activeTurns.get(idempotencyKey) : undefined;
      if (!turn && this.activeTurns.size === 1) {
        turn = this.activeTurns.values().next().value;
      }
      if (!turn) return;

      // Accumulate and emit delta text
      const delta = payload[DELTA_TEXT_FIELD] as string | undefined;
      if (delta) {
        turn.accumulated += delta;
        turn.onDelta(delta);
      }

      // Check for completion
      if (payload['status'] === DONE_STATUS_VALUE) {
        // Prefer the full message snapshot if provided, otherwise use accumulated
        const fullText = (payload['message'] as Record<string, unknown> | undefined)?.['content'] as string
          ?? turn.accumulated;

        // Find the actual key to delete
        let keyToDelete: string | undefined = idempotencyKey;
        if (!keyToDelete) {
          for (const [k, v] of this.activeTurns) {
            if (v === turn) { keyToDelete = k; break; }
          }
        }
        if (keyToDelete) this.activeTurns.delete(keyToDelete);

        turn.resolve(fullText);
      }
    }
  }
}
