// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Test-only helpers for the OVSA event stream. The daemon consumes OVSA
// `type` + normalized `payload`; focused tests write DSH-shaped data, so these
// helpers call the PRODUCTION wire translator (`src/dsh-plugin/events.mjs`)
// instead of keeping a second copy: a fixture that normalizes differently from
// the wire would make tests pass with payloads the real bridge never sends (or
// hide payloads the wire rejects). `error` is the one reserved OVSA type the
// production translator does not produce; tests build it explicitly here.

import { translateDshEvent } from '../src/dsh-plugin/events.mjs';

/** Normalize a DSH-shaped event payload ({message:…}, {callId,…}, …) to OVSA. */
export function ovsaPayload(type, data = {}) {
  if (type === 'error') {
    // Reserved OVSA type: the current plugin never emits it (schema §2.3).
    // Tests exercise the reducer's missing-terminal fallback with it.
    return { message: data?.message || data?.error?.message || 'dsh failed' };
  }
  const translated = translateDshEvent({ type, data });
  if (!translated) throw new Error(`fixture: unsupported OVSA event type ${JSON.stringify(type)}`);
  return translated.payload;
}

/** `{type, data}` (native test input) -> `{type, payload}` (OVSA event). */
export function toOvsaEvent(event) {
  return { type: event.type, payload: ovsaPayload(event.type, event.data ?? {}) };
}

/** One `ovsa/session/event` frame for a lease; `seq` is allocated by the caller. */
export function ovsaEventFrame({ sessionId, seq, type, payload, sourceSeq = seq, turnId = null }) {
  return {
    method: 'ovsa/session/event',
    params: { sessionId, seq, sourceSeq, turnId, type, payload },
  };
}
