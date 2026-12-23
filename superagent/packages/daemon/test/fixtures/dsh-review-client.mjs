// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A stand-in for the shared DSH session client in review-regression tests: it
// starts stopped like the daemon's client at a worker-only boot, records every
// lease, and answers each prompt with a completed turn. No DSH process exists.
//
// S1: the wire is OVSA, not DSH's native `session.event`. `lease.emit` runs the
// production translator and the daemon-side continuity tracker (the same parts
// `SessionLease._notify` runs) so the fake cannot drift from the real wire:
// native events are dropped, whitelisted ones take the next contiguous `seq`.

import { randomUUID } from 'node:crypto';
import { DSH_OVSA_NOTIFICATIONS } from '../../src/dsh-contract.mjs';
import { DshEventStream } from '../../src/dsh-event-stream.mjs';
import { translateDshEvent } from '../../src/dsh-plugin/events.mjs';

export function createReviewDshClient({ running = false, reply = null } = {}) {
  let sessionSeq = 0;
  let messageSeq = 0;
  const lost = new Set();
  const client = {
    running,
    stateName: running ? 'running' : 'stopped',
    starts: 0,
    stops: 0,
    handshake: { provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 5_000, controlTimeoutMs: 5_000, releaseTimeoutMs: 5_000 },
    leases: [],
    async start() {
      client.starts += 1;
      client.running = true;
      client.stateName = 'running';
      return client;
    },
    async stop() {
      client.stops += 1;
      client.running = false;
      client.stateName = 'stopped';
    },
    request() { return Promise.resolve({}); },
    onServerRequest() { return () => {}; },
    onConnectionLost(fn) { lost.add(fn); return () => lost.delete(fn); },
    lease(spec) {
      sessionSeq += 1;
      const sessionId = `review-session-${sessionSeq}`;
      const lease = {
        spec,
        sessionId,
        attempt: `review-attempt-${sessionSeq}`,
        state: 'new',
        authority: spec.authority,
        notifications: new Set(),
        // The continuity tracker a real SessionLease creates with the lease;
        // the worker reads it directly (`lease.eventStream`) to attribute
        // losses and take them into the turn outcome.
        eventStream: new DshEventStream({ sessionId }),
        ovsaSeq: 0,
        releases: 0,
        opens: 0,
        resumes: [],
        eventStream: new DshEventStream({ sessionId: `review-session-${sessionSeq}` }),
        ovsaSeq: 0,
        async open() {
          lease.opens += 1;
          lease.state = 'open';
          return { sessionId: lease.sessionId, cwd: spec.cwd };
        },
        async resume(sessionId) {
          lease.resumes.push(sessionId);
          lease.sessionId = sessionId;
          lease.eventStream.sessionId = sessionId;
          lease.state = 'open';
          return { sessionId };
        },
        async setAuthority(authority) {
          lease.authority = authority;
          return { authority };
        },
        request(method, params = {}) {
          if (method === 'session/prompt') {
            const messageId = `review-msg-${++messageSeq}`;
            const text = (params.contentBlocks ?? [])
              .filter((block) => block?.type === 'text').map((block) => block.text).join('');
            const answer = reply ? reply(text, { lease }) : `echo: ${text.split('\n')[0]}`;
            queueMicrotask(() => {
              lease.emit({ type: 'user/message', data: { id: messageId } });
              lease.emit({ type: 'assistant/message', data: {
                message: { content: [{ type: 'text', text: answer }] },
                usage: { inputTokens: 3, cacheReadTokens: 0, outputTokens: 4, reasoningTokens: 0 },
              } });
              lease.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
            });
            return Promise.resolve({ messageId });
          }
          if (method === 'session/wait') return Promise.resolve({});
          return Promise.resolve({});
        },
        onNotification(fn) {
          lease.notifications.add(fn);
          return () => lease.notifications.delete(fn);
        },
        noteTurnStart() { return lease.eventStream.noteTurnStart(); },
        noteTurnEnd() { return lease.eventStream.noteTurnEnd(); },
        takeEventsLost() { return lease.eventStream.takeEventsLost(); },
        async release() {
          lease.state = 'sealed';
          lease.releases += 1;
        },
        emit(event) {
          // S1: the sessions plugin translates each whitelisted DSH event into
          // an OVSA `{type, payload}` and numbers it contiguously; drop types
          // never consume a seq. The production translator is imported so this
          // fixture follows the real mapping instead of a copy of it.
          const translated = translateDshEvent(event);
          if (!translated) return;
          lease.ovsaSeq += 1;
          const params = {
            sessionId: lease.sessionId,
            seq: lease.ovsaSeq,
            sourceSeq: lease.ovsaSeq,
            turnId: translated.type === 'user/message' ? null : 1,
            type: translated.type,
            payload: translated.payload,
          };
          // Like `SessionLease._notify`: the daemon-side continuity tracker
          // sees the frame before any listener (a duplicate/out-of-order seq
          // is withheld rather than reduced twice).
          if (!lease.eventStream.observeEvent(params)) return;
          const frame = { method: DSH_OVSA_NOTIFICATIONS.event, params };
          for (const fn of [...lease.notifications]) fn(frame);
        },
      };
      client.leases.push(lease);
      return lease;
    },
    lose(message = 'dsh exited (code 1, signal null)') {
      const error = Object.assign(new Error(message), { code: 'DSH_CONNECTION_LOST', name: 'DshConnectionLostError' });
      client.running = false;
      client.stateName = 'stopped';
      for (const fn of [...lost]) fn(error);
      return error;
    },
    randomId: randomUUID,
  };
  return client;
}
