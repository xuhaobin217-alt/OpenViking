#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Fake DSH host process for the v1 arm. It replaces the DSH process that
// carries the real `dsh-host/plugin.mjs` (a Cordis plugin that cannot load
// without a real DSH runtime) but speaks the same host wire protocol the real
// `DshHost` manager writes/reads:
//
//   manager -> host: {"channel": id, "method": "bind", "params": spec}
//                    {"channel": id, "method": "release"}
//                    {"channel": id, "method": "frame", "frame": <json-rpc>}
//   host -> manager: {"channel": id, "frame": <json-rpc | host/bound>}
//
// The manager, ticket file, loopback TCP, channel child process, framers and
// driver in the v1 arm are the real upstream code; only the DSH internals are
// this fake.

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
const DEBUG = process.env.PHASE1_DEBUG === '1';
function dbg(record) {
  if (!DEBUG || !TRACE) return;
  try { fs.appendFileSync(TRACE, `${JSON.stringify({ t: 'dbg', ...record })}\n`); } catch { /* best effort */ }
}

if (process.argv.includes('--version')) {
  trace({ t: 'spawn', role: 'v1-probe', pid: process.pid, at: Date.now(), argv: process.argv.slice(2) });
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

trace({ t: 'spawn', role: 'v1-host', pid: process.pid, at: Date.now(), argv: process.argv.slice(2) });

const events = JSON.parse(fs.readFileSync(EVENTS_PATH, 'utf8')).events;
const backend = new Backend({
  events,
  sessionFile: process.env.PHASE1_SESSION_FILE || null,
  closeMode: process.env.PHASE1_CLOSE_MODE || 'resume',
  turnDelayMs: Number(process.env.PHASE1_TURN_DELAY_MS || 0),
  requireBind: false,
  version: VERSION,
  trace: TRACE,
  statsFile: STATS,
  role: 'v1-host',
});

const channels = new Map(); // channel id -> { id, spec, sessionId }
const sessionChannel = new Map(); // sessionId -> channel id
let lastChannel = null;

const writeFrame = (channel, frame) => {
  dbg({ dir: 'out', channel, frame });
  sendLine(process.stdout, { channel, frame }, backend.stats);
};

backend.send = (frame) => {
  const sessionId = frame.params?.sessionId;
  const channel = sessionChannel.get(sessionId) ?? lastChannel;
  if (!channel) return;
  writeFrame(channel, frame);
};

const V1_METHODS = [
  'session/steer', 'session/cancel',
  'superagent/llm/models', 'superagent/llm/model/info', 'superagent/session/model/select',
];

function setChannelSession(channel, sessionId) {
  if (!channel || typeof sessionId !== 'string') return;
  channel.sessionId = sessionId;
  sessionChannel.set(sessionId, channel.id);
  lastChannel = channel.id;
}

function reply(channel, id, result) {
  writeFrame(channel.id, { jsonrpc: '2.0', id, result });
}

function replyError(channel, id, error) {
  writeFrame(channel.id, {
    jsonrpc: '2.0', id,
    error: { code: Number.isSafeInteger(error?.code) ? error.code : -32603, message: error?.message ?? String(error) },
  });
}

async function handleFrame(channel, frame) {
  const { id, method, params = {} } = frame;
  if (method === 'superagent/hello') {
    return reply(channel, id, { bridge: 'superagent-dsh-bridge', version: 2, methods: V1_METHODS });
  }
  if (method === 'initialize') return reply(channel, id, {});
  if (method === 'superagent/llm/model/info') {
    return reply(channel, id, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
  }
  if (method === 'superagent/llm/models') return reply(channel, id, { providers: [] });
  if (method === 'superagent/session/model/select') {
    setChannelSession(channel, params.sessionId);
    return reply(channel, id, {
      provider: params.provider, model: params.model,
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
    });
  }
  if (method === 'session/working-directory/get') {
    setChannelSession(channel, params.sessionId);
    const result = backend.workingDirectoryGet(params);
    return reply(channel, id, { cwd: channel.spec?.cwd ?? result.cwd });
  }
  if (method === 'session/resume') {
    setChannelSession(channel, params.sessionId);
    return reply(channel, id, backend.resume(params));
  }
  if (method === 'session/steer' || method === 'session/prompt') {
    setChannelSession(channel, params.sessionId);
    const result = method === 'session/steer' ? backend.steer(params) : backend.prompt(params);
    return reply(channel, id, result);
  }
  if (method === 'session/wait') {
    setChannelSession(channel, params.sessionId);
    const result = await backend.wait(params);
    return reply(channel, id, result);
  }
  if (method === 'session/cancel') {
    setChannelSession(channel, params.sessionId);
    return reply(channel, id, backend.cancel(params));
  }
  if (method === 'channel/close') {
    const sessionId = channel.sessionId;
    const result = sessionId ? backend.closeChannel({ sessionId }) : {};
    return reply(channel, id, result);
  }
  if (method === 'shutdown') return reply(channel, id, { ok: true });
  return replyError(channel, id, Object.assign(new Error(`Unsupported host method: ${method}`), { code: -32601 }));
}

let partial = '';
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
    let packet;
    try { packet = JSON.parse(line); } catch { continue; }
    dbg({ dir: 'in', packet });
    if (packet.method === 'bind') {
      const channel = { id: packet.channel, spec: packet.params ?? {}, sessionId: null };
      channels.set(channel.id, channel);
      lastChannel = channel.id;
      writeFrame(channel.id, { method: 'host/bound', params: { pid: process.pid } });
      continue;
    }
    const channel = channels.get(packet.channel);
    if (!channel) continue;
    if (packet.method === 'release') {
      channels.delete(channel.id);
      continue;
    }
    // The manager forwards a frame as {channel, frame} with no `method` field.
    if (packet.frame) {
      const frame = packet.frame;
      if (frame.id === undefined) continue; // the daemon sends no notifications to the host
      handleFrame(channel, frame).catch((error) => replyError(channel, frame.id, error));
    }
  }
});

let exiting = false;
function finish(code = 0) {
  if (exiting) return;
  exiting = true;
  backend.writeStats();
  setTimeout(() => process.exit(code), 10).unref?.();
  // Exit promptly once stdout has drained; the 10ms bound only guards a stall.
  process.stdout.write('', () => process.exit(code));
}
process.stdin.once('end', () => finish(0));
process.stdin.once('close', () => finish(0));
process.once('SIGTERM', () => finish(0));
process.once('SIGINT', () => finish(0));
backend.writeStats();
