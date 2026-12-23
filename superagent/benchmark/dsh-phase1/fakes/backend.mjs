// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared fake DSH session state machine for the Phase 1 benchmark.
//
// The v1 arm and the v2 arm each run their own real daemon-side adapter and
// process/IPC topology; only the DSH process internals (stock server, OVSA
// bridge/sessions plugin, model and tools) are replaced by a fake. Both fake
// processes speak their own wire protocol over the same backend, so the
// session semantics, the 27-event fixture turn, the answer timing and the
// message ids are identical in both arms. No model, tool, real DSH or sleep
// runs here: the turn replay is synchronous (setImmediate) unless the
// diagnostic PHASE1_TURN_DELAY_MS is set.

import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const FIXTURE_VERSION = '0.3.0-rc.4';

const clone = (value) => structuredClone(value);

function zeroUsage() {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
}

function addUsage(target, usage = {}) {
  target.inputTokens += Number(usage.inputTokens) || 0;
  target.cachedInputTokens += Number(usage.cachedInputTokens) || 0;
  target.outputTokens += Number(usage.outputTokens) || 0;
  target.reasoningTokens += Number(usage.reasoningTokens) || 0;
}

function textOf(event) {
  if (event.type !== 'assistant/message') return '';
  return (event.data?.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

// The event stream as both arms must send it: type + data, with the per-turn
// message id normalized (it is msg-1, msg-2, ... in both arms and both
// processes restart the sequence after a backend loss; the placeholder keeps
// the hash comparable across arms and restarts).
export function eventStreamHash(events) {
  const normalized = events.map(({ type, data }) => ({
    type,
    data: type === 'user/message' && data && typeof data === 'object' ? { ...data, id: '$MESSAGE' } : data,
  }));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export class Backend {
  /**
   * @param {object} options
   * @param {Array<{type: string, data: object}>} options.events - the fixture events of one turn.
   * @param {string|null} [options.sessionFile] - durable session registry across restarts.
   * @param {'resume'|'seal'} [options.closeMode] - what a v1 `channel/close` does to its session.
   * @param {number} [options.turnDelayMs] - diagnostic delay before a turn starts (default 0).
   * @param {boolean} [options.requireBind] - v2: a session must be bound before open/resume.
   * @param {string} [options.version] - the `--version` string.
   * @param {string|null} [options.trace] - append-only JSONL trace (spawn/turn records).
   * @param {string|null} [options.statsFile] - cumulative counters, rewritten after each turn.
   * @param {string} [options.role] - `v1-host` | `v2-dsh`, for the trace.
   */
  constructor({
    events, sessionFile = null, closeMode = 'resume', turnDelayMs = 0, requireBind = false,
    version = FIXTURE_VERSION, trace = null, statsFile = null, role = 'fake',
  }) {
    this.events = events;
    this.sessionFile = sessionFile;
    this.closeMode = closeMode;
    this.turnDelayMs = Number(turnDelayMs) > 0 ? Number(turnDelayMs) : 0;
    this.requireBind = requireBind;
    this.version = version;
    this.trace = trace;
    this.statsFile = statsFile;
    this.role = role;
    this.sessions = new Map();
    this.seq = 0;
    this.messageSeq = 0;
    this.turnSeq = 0;
    this.stats = {
      pid: process.pid, role, framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0,
      eventsSent: 0, turns: 0, spawns: 1,
    };
    this.send = () => { throw new Error('backend has no transport'); };
    this._load();
  }

  traceRecord(record) {
    if (!this.trace) return;
    try { fs.appendFileSync(this.trace, `${JSON.stringify(record)}\n`); } catch { /* best effort */ }
  }

  _load() {
    if (!this.sessionFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
      for (const [id, row] of Object.entries(saved.sessions ?? {})) {
        this.sessions.set(id, { id, created: Boolean(row.created), sealed: Boolean(row.sealed), bound: null, attempt: null, turnDone: true, waiters: [] });
      }
    } catch { /* no durable state yet */ }
  }

  _persist() {
    if (!this.sessionFile) return;
    const sessions = {};
    for (const [id, row] of this.sessions) sessions[id] = { created: row.created, sealed: row.sealed };
    fs.writeFileSync(this.sessionFile, `${JSON.stringify({ sessions })}\n`, { mode: 0o600 });
  }

  _session(id, { create = false } = {}) {
    if (typeof id !== 'string' || !id) throw new Error('sessionId must be a non-empty string');
    const existing = this.sessions.get(id);
    if (existing) return existing;
    if (!create) throw new Error(`unknown session: ${id}`);
    const session = { id, created: false, sealed: false, bound: null, attempt: null, turnDone: true, waiters: [] };
    this.sessions.set(id, session);
    return session;
  }

  // --- v2 bind surface ------------------------------------------------------

  bind({ sessionId, attempt = null, spec }) {
    if (!spec || typeof spec !== 'object') throw new Error('spec must be an object');
    const session = this._session(sessionId, { create: true });
    if (session.sealed) throw new Error(`session ${sessionId} is sealed`);
    if (session.bound) {
      if (attempt && session.attempt === attempt) {
        if (JSON.stringify(session.bound) !== JSON.stringify(spec)) throw new Error(`session ${sessionId} bind attempt conflicts with its bound spec`);
        return { sessionId, role: spec.role, reused: true };
      }
      throw new Error(`session ${sessionId} is already bound`);
    }
    session.bound = clone(spec);
    session.attempt = attempt;
    return { sessionId, role: spec.role };
  }

  authority({ sessionId, authority }) {
    const session = this._session(sessionId);
    this._requireBound(session);
    if (session.sealed) throw new Error(`session ${sessionId} is sealed`);
    if (typeof authority !== 'string' || !authority.trim()) throw new Error('authority must be a non-empty string');
    session.bound.authority = authority;
    return { sessionId, authority: 'current' };
  }

  release({ sessionId }) {
    const session = this._session(sessionId);
    this._requireBound(session);
    session.sealed = true;
    this._persist();
    return {};
  }

  abandon({ sessionId }) {
    const session = this.sessions.get(sessionId);
    if (!session) return { sessionId, abandoned: false };
    if (session.created) {
      session.sealed = true;
      this._persist();
      return { sessionId, abandoned: false, sealed: true };
    }
    this.sessions.delete(sessionId);
    this._persist();
    return { sessionId, abandoned: true };
  }

  _requireBound(session) {
    if (this.requireBind && !session.bound) throw new Error(`session ${session.id} was used before ovsa/session/bind`);
  }

  // --- stock session surface -------------------------------------------------

  workingDirectoryGet({ sessionId }) {
    const session = this._session(sessionId, { create: true });
    this._requireBound(session);
    if (session.sealed) throw new Error(`session ${sessionId} is sealed`);
    session.created = true;
    this._persist();
    return { cwd: session.bound?.cwd ?? process.cwd() };
  }

  resume({ sessionId }) {
    const session = this._session(sessionId, { create: true });
    this._requireBound(session);
    if (session.sealed) throw new Error(`session ${sessionId} is sealed`);
    session.created = true;
    this._persist();
    return {};
  }

  prompt(params) { return this._input(params); }

  steer(params) { return this._input(params); }

  _input(params) {
    const session = this._session(params.sessionId);
    this._requireBound(session);
    if (session.sealed) throw new Error(`session ${session.id} is sealed`);
    if (!session.created) throw new Error(`unknown session: ${session.id}`);
    const messageId = `msg-${++this.messageSeq}`;
    const text = (params.contentBlocks ?? []).filter(block => block?.type === 'text').map(block => block.text).join('');
    session.turnDone = false;
    session.cpuStart = process.cpuUsage();
    session.inputText = text;
    const run = () => this._runTurn(session, messageId);
    if (this.turnDelayMs > 0) {
      const timer = setTimeout(run, this.turnDelayMs);
      timer.unref?.();
    } else {
      setImmediate(run);
    }
    return { messageId };
  }

  wait({ sessionId }) {
    const session = this._session(sessionId);
    this._requireBound(session);
    if (session.turnDone) return {};
    return new Promise((resolve) => { session.waiters.push(resolve); });
  }

  cancel({ sessionId }) {
    const session = this._session(sessionId);
    this._requireBound(session);
    return {};
  }

  // v1 only: a worker channel's `channel/close`.
  closeChannel({ sessionId }) {
    const session = this.sessions.get(sessionId);
    if (!session) return {};
    if (this.closeMode === 'seal') {
      session.sealed = true;
      this._persist();
    }
    return {};
  }

  // --- turn replay ------------------------------------------------------------

  _buildTurn(messageId) {
    return this.events.map((event) => {
      const data = clone(event.data);
      if (event.type === 'user/message' && data && typeof data === 'object') data.id = messageId;
      return { type: event.type, data };
    });
  }

  _emit(session, type, data, seq, eventBytes) {
    const frame = {
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId: session.id, event: { type, seq, data } },
    };
    eventBytes.total += Buffer.byteLength(JSON.stringify(frame)) + 1;
    this.stats.eventsSent += 1;
    this.send(frame);
  }

  _status(session, status) {
    this.send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId: session.id, status } });
  }

  _runTurn(session, messageId) {
    if (session.sealed || session.turnDone) return;
    this.turnSeq += 1;
    const turnIndex = this.turnSeq;
    this.stats.turns += 1;
    const events = this._buildTurn(messageId);
    const eventBytes = { total: 0 };
    const usage = zeroUsage();
    let assistantText = '';
    for (const event of events) {
      if (event.type === 'assistant/message') {
        const text = textOf(event);
        if (text) assistantText = text;
        if (event.data?.usage) addUsage(usage, event.data.usage);
      }
    }
    this._status(session, 'running');
    let seq = this.seq;
    for (const event of events) {
      seq += 1;
      this._emit(session, event.type, event.data, seq, eventBytes);
    }
    this.seq = seq;
    this._status(session, 'idle');
    session.turnDone = true;
    const cpu = process.cpuUsage(session.cpuStart);
    const trace = {
      t: 'turn', role: this.role, pid: process.pid, at: Date.now(), turnIndex,
      sessionId: session.id, messageId, events: events.length,
      eventHash: eventStreamHash(events), eventBytes: eventBytes.total,
      text: assistantText, usage, cpuUs: cpu.user + cpu.system,
    };
    for (const resolve of session.waiters.splice(0)) resolve({});
    this.traceRecord(trace);
    this.writeStats();
  }

  // --- stats ------------------------------------------------------------------

  writeStats() {
    if (!this.statsFile) return;
    try { fs.writeFileSync(this.statsFile, `${JSON.stringify(this.stats)}\n`, { mode: 0o600 }); } catch { /* best effort */ }
  }
}

export function sendLine(stream, value, stats) {
  const line = `${JSON.stringify(value)}\n`;
  stats.framesOut += 1;
  stats.bytesOut += Buffer.byteLength(line);
  stream.write(line);
}
