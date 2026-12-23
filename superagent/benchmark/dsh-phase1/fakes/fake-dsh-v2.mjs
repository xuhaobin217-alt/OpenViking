#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Fake DSH process for the v2 arm: stdio JSON-RPC with the OVSA bridge v4 and
// the OVSA sessions plugin surface, over the shared `backend.mjs`. The real
// `DshSessionClient`, `SessionLease`, `DshSessionBook`, `DshLeaseTransport`,
// driver, engine and `WorkerExecutor` all run unchanged against it; only the
// DSH internals (stock server, bridge, sessions plugin, model/tools) are
// replaced.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Backend, sendLine } from './backend.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_PATH = process.env.PHASE1_FIXTURE || path.join(HERE, '..', 'fixtures', 'turn-events.json');
const TRACE = process.env.PHASE1_TRACE || null;
const STATS = process.env.PHASE1_STATS || null;
const VERSION = '0.3.0-rc.4';

function trace(record) {
  if (!TRACE) return;
  try { fs.appendFileSync(TRACE, `${JSON.stringify(record)}\n`); } catch { /* best effort */ }
}

if (process.argv.includes('--version')) {
  trace({ t: 'spawn', role: 'v2-probe', pid: process.pid, at: Date.now(), argv: process.argv.slice(2) });
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

trace({ t: 'spawn', role: 'v2-dsh', pid: process.pid, at: Date.now(), argv: process.argv.slice(2) });

const events = JSON.parse(fs.readFileSync(EVENTS_PATH, 'utf8')).events;
const backend = new Backend({
  events,
  sessionFile: process.env.PHASE1_SESSION_FILE || null,
  closeMode: process.env.PHASE1_CLOSE_MODE || 'resume',
  turnDelayMs: Number(process.env.PHASE1_TURN_DELAY_MS || 0),
  requireBind: true,
  version: VERSION,
  trace: TRACE,
  statsFile: STATS,
  role: 'v2-dsh',
});

backend.send = (frame) => sendLine(process.stdout, frame, backend.stats);

// The bridge surface this DSH build must advertise (v2 tree: bridge v4,
// DSH_BRIDGE_DAEMON_METHODS, no protocol/capabilities field yet).
const BRIDGE_METHODS = [
  'session/steer', 'session/cancel',
  'superagent/llm/models', 'superagent/llm/model/info', 'superagent/session/model/select',
  'ovsa/session/bind', 'ovsa/session/abandon', 'ovsa/session/authority', 'ovsa/session/release',
];

function reply(id, result) {
  sendLine(process.stdout, { jsonrpc: '2.0', id, result: result === undefined ? null : result }, backend.stats);
}

function replyError(id, error) {
  sendLine(process.stdout, {
    jsonrpc: '2.0', id,
    error: { code: Number.isSafeInteger(error?.code) ? error.code : -32603, message: error?.message ?? String(error) },
  }, backend.stats);
}

async function handle(frame) {
  const { id, method, params = {} } = frame;
  try {
    if (method === 'superagent/hello') return reply(id, { bridge: 'superagent-dsh-bridge', version: 4, methods: BRIDGE_METHODS });
    if (method === 'initialize') return reply(id, {});
    if (method === 'superagent/llm/model/info') {
      return reply(id, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
    }
    if (method === 'superagent/llm/models') return reply(id, { providers: [] });
    if (method === 'superagent/session/model/select') {
      return reply(id, {
        provider: params.provider, model: params.model,
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      });
    }
    if (method === 'ovsa/session/bind') return reply(id, backend.bind(params));
    if (method === 'ovsa/session/authority') return reply(id, backend.authority(params));
    if (method === 'ovsa/session/release') return reply(id, backend.release(params));
    if (method === 'ovsa/session/abandon') return reply(id, backend.abandon(params));
    if (method === 'session/working-directory/get') return reply(id, backend.workingDirectoryGet(params));
    if (method === 'session/resume') return reply(id, backend.resume(params));
    if (method === 'session/steer') return reply(id, backend.steer(params));
    if (method === 'session/prompt') return reply(id, backend.prompt(params));
    if (method === 'session/wait') return reply(id, await backend.wait(params));
    if (method === 'session/cancel') return reply(id, backend.cancel(params));
    if (method === 'shutdown') {
      reply(id, { ok: true });
      shutdown = true;
      finish(0);
      return;
    }
    return replyError(id, Object.assign(new Error(`Unsupported method: ${method}`), { code: -32601 }));
  } catch (error) {
    replyError(id, error);
  }
}

let partial = '';
let shutdown = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  partial += chunk;
  let index;
  while ((index = partial.indexOf('\n')) >= 0) {
    const line = partial.slice(0, index);
    partial = partial.slice(index + 1);
    if (!line.trim()) continue;
    backend.stats.framesIn += 1;
    backend.stats.bytesIn += Buffer.byteLength(line) + 1;
    let frame;
    try { frame = JSON.parse(line); } catch { continue; }
    if (frame.method === 'shutdown') shutdown = true;
    if (frame.id === undefined) continue;
    void handle(frame);
  }
});

let finished = false;
function finish(code = 0) {
  if (finished) return;
  finished = true;
  backend.writeStats();
  process.stdout.write('', () => process.exit(code));
  setTimeout(() => process.exit(code), 100).unref?.();
}
process.stdin.once('end', () => finish(0));
process.once('SIGTERM', () => finish(0));
process.once('SIGINT', () => finish(0));
backend.writeStats();
