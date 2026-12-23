// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OVSA event stream continuity for one bound DSH session (S1). The sessions
// plugin numbers every event that should enter the OVSA stream (seq 1, 2, 3, …)
// and answers a knowingly undeliverable event with `ovsa/session/gap`. This
// module owns the daemon-side half of that contract for one lease:
//
//   - strict baseline: a new lease expects seq 1; a first event above 1 or a
//     first gap above 1 is missing data, not a new baseline;
//   - continuity: a jump records `[expected, seq-1]` as lost, a regular gap
//     records its inclusive `[fromSeq, toSeq]`, and a duplicate/out-of-order
//     event is recorded and NOT forwarded to the reducer;
//   - turn attribution: losses observed while a turn is open belong to that
//     turn, losses observed between turns are pending and are inherited by the
//     next turn that starts on this lease (`noteTurnStart`); `takeEventsLost`
//     hands the accumulated losses to the turn's outcome and clears them;
//   - delivery: events accepted while no turn consumer can receive them are
//     buffered here, so an event observed during open/resume or between turns
//     is drained into the next turn's reducer instead of being dropped. A
//     listener that applied an event marks it consumed; events left
//     unconsumed at the end of a turn are recorded as losses, not silently lost;
//   - status is not part of the event stream and never touches the tracker.
//
// The wire names have one definition in `dsh-contract.mjs`; re-export them
// from this module so the daemon-side tests can keep importing the continuity
// tracker and its event taxonomy from one place.
import * as dshContract from './dsh-contract.mjs';

const { DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS } = dshContract;

export { DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS };

// `DSH_ERROR_CODES.eventsLost`/`eventsOutOfOrder` are the protocol's structured
// markers for data loss. The wire contract owns their names; the fallbacks keep
// a daemon built against an older contract compiling until the wire contract
// lands (the values are the schema's target names).
const CONTRACT_CODES = dshContract.DSH_ERROR_CODES ?? {};
export const EVENTS_LOST_CODE = CONTRACT_CODES.eventsLost ?? CONTRACT_CODES.EVENTS_LOST
  ?? dshContract.EVENTS_LOST ?? 'EVENTS_LOST';
export const EVENTS_OUT_OF_ORDER_CODE = CONTRACT_CODES.eventsOutOfOrder ?? CONTRACT_CODES.EVENTS_OUT_OF_ORDER
  ?? dshContract.EVENTS_OUT_OF_ORDER ?? 'EVENTS_OUT_OF_ORDER';

// A sequence bound that leaves `expectedSeq` a safe integer after advancing.
// Inferring a gap past this would make every later event compare against an
// unsafe integer and wedge the stream.
const MAX_EVENT_SEQ = Number.MAX_SAFE_INTEGER - 1;

// How many accepted events may wait for a turn consumer before the oldest are
// not retained. Events are consumed in order during a turn, so this only caps
// the no-listener window (open/resume/between turns).
export const DSH_EVENT_BUFFER_LIMIT = 4096;

const isSafeSeq = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_EVENT_SEQ;

const safeEntry = (entry) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  return { ...entry };
};

/**
 * The materialised cost of one OVSA stream gap: either a range the sender
 * declared with `gap`, a range inferred from a seq jump, an event that was
 * received but could not be reduced, or an invalid event/gap that had no usable
 * seq/range. `unannounced` is a jump without a gap; `invalid_gap`/`invalid_event`
 * are protocol errors; `processing_failed` is a listener (reducer) exception on
 * an otherwise valid event.
 * @typedef {{kind: 'gap', fromSeq: number, toSeq: number, reason: string}
 *   | {kind: 'out-of-order', seq: number, expected: number, reason?: string}
 *   | {kind: 'invalid-event' | 'invalid-gap', expected: number, reason: string}} DshEventLoss
 */

export function eventLossFields(lost) {
  const entries = Array.isArray(lost) ? lost.map(safeEntry) : [];
  const gaps = entries
    .filter(entry => entry?.kind === 'gap'
      && isSafeSeq(entry.fromSeq) && isSafeSeq(entry.toSeq) && entry.fromSeq <= entry.toSeq)
    .map(({ fromSeq, toSeq }) => ({ fromSeq, toSeq }));
  gaps.sort((left, right) => left.fromSeq - right.fromSeq || left.toSeq - right.toSeq);
  const merged = [];
  for (const range of gaps) {
    const last = merged.at(-1);
    if (last && range.fromSeq <= last.toSeq + 1) last.toSeq = Math.max(last.toSeq, range.toSeq);
    else merged.push({ ...range });
  }
  const ranges = merged.map(({ fromSeq, toSeq }) => [fromSeq, toSeq]);
  const outOfOrder = [];
  for (const entry of entries) {
    if (entry?.kind === 'out-of-order') {
      outOfOrder.push({ seq: Number.isSafeInteger(entry.seq) ? entry.seq : null, expected: entry.expected, ...(entry.reason ? { reason: entry.reason } : {}) });
    } else if (entry?.kind === 'invalid-event' || entry?.kind === 'invalid-gap') {
      outOfOrder.push({ seq: null, expected: entry.expected, reason: entry.reason });
    }
  }
  const invalid = entries.filter(entry => entry?.kind !== 'gap'
    && entry?.kind !== 'out-of-order' && entry?.kind !== 'invalid-event' && entry?.kind !== 'invalid-gap');
  return { entries, merged, ranges, outOfOrder, invalid };
}

/**
 * Build the turn-level error for accumulated losses (`dsh-event-loss-policy.md`
 * §3.6). Missing ranges are inclusive, merged ascending and rendered as
 * `X..Y`; duplicates/out-of-order events are reported beside them. The error
 * carries the structured loss fields (`eventsLost: true`, `eventsLostRanges`
 * as `[[from, to], …]`, `eventsOutOfOrder`, and the target code) so no generic
 * layer has to parse the message. Returns null only when there is nothing to
 * report; an unrecognized loss entry is never silently dropped.
 * @param {readonly DshEventLoss[]} lost
 */
export function dshEventsLostError(lost) {
  if (!Array.isArray(lost) || lost.length === 0) return null;
  const { entries, merged, ranges, outOfOrder, invalid } = eventLossFields(lost);
  const rangesText = merged.map(range => `${range.fromSeq}..${range.toSeq}`).join(', ');
  const firstDisorder = outOfOrder[0];
  let message;
  if (merged.length > 0) {
    message = `event stream gap: seq ${rangesText}`;
    if (firstDisorder) {
      message += `; out of order: seq ${firstDisorder.seq === null ? 'invalid' : firstDisorder.seq} (expected ${firstDisorder.expected ?? 'unknown'})`;
    }
  } else if (firstDisorder) {
    message = `event stream out of order: seq ${firstDisorder.seq === null ? 'invalid' : firstDisorder.seq} (expected ${firstDisorder.expected ?? 'unknown'})`;
  } else {
    // A non-empty lost list with no renderable range/entry is still a loss:
    // fail closed rather than returning null and letting the turn succeed.
    message = 'event stream loss: unrecognized loss entry';
  }
  const code = merged.length === 0 && outOfOrder.length > 0 && invalid.length === 0
    ? EVENTS_OUT_OF_ORDER_CODE
    : EVENTS_LOST_CODE;
  const error = new Error(message);
  error.code = code;
  error.eventsLost = true;
  error.eventsLostRanges = ranges;
  error.eventsOutOfOrder = outOfOrder;
  // The raw entries stay on the error for diagnostics/log fields; the
  // structured public shape is `eventsLost` + `eventsLostRanges`.
  error.eventsLostEntries = entries;
  return error;
}

/**
 * Continuity state for one lease's OVSA stream. Created with the lease, before
 * bind/open, so no event can arrive before it is watching.
 */
export class DshEventStream {
  constructor({ sessionId = null, bufferLimit = DSH_EVENT_BUFFER_LIMIT } = {}) {
    this.sessionId = sessionId;
    // A bind's first eligible event is seq 1. Keeping that expectation from
    // the start (instead of taking the first observed seq as the baseline)
    // makes a lost first event visible even when its gap was lost too.
    this.expectedSeq = 1;
    // Losses observed while no turn is open, and while one is open. The next
    // `noteTurnStart` adopts pending losses so the turn fails with them.
    this.pendingLost = [];
    this.eventsLost = [];
    this.inTurn = false;
    // Accepted events not yet delivered to / consumed by a turn reducer. See
    // `takePendingEvents`, `consumeEvent`, and `failPendingEvents`.
    this.pendingEvents = [];
    this.bufferLimit = Number.isSafeInteger(bufferLimit) && bufferLimit > 0 ? bufferLimit : DSH_EVENT_BUFFER_LIMIT;
  }

  /** Open a turn on this lease; pending losses become this turn's losses. */
  noteTurnStart() {
    this.inTurn = true;
    if (this.pendingLost.length > 0) {
      this.eventsLost.push(...this.pendingLost);
      this.pendingLost.length = 0;
    }
    return [...this.eventsLost];
  }

  /** Close the turn window; losses now accumulate as pending for the next one. */
  noteTurnEnd() {
    this.inTurn = false;
    return [...this.eventsLost];
  }

  /** All losses accumulated since the last take (turn losses, then pending). */
  peekEventsLost() {
    return [...this.eventsLost, ...this.pendingLost];
  }

  /** Hand the accumulated losses to the caller and clear them. */
  takeEventsLost() {
    // Turn losses were observed before any pending losses recorded after the
    // turn window closed, so keeping turn-first preserves arrival order in the
    // common case; the error formatter sorts ranges regardless.
    const lost = [...this.eventsLost, ...this.pendingLost];
    this.pendingLost.length = 0;
    this.eventsLost.length = 0;
    this.inTurn = false;
    return lost;
  }

  _record(entry) {
    (this.inTurn ? this.eventsLost : this.pendingLost).push(entry);
  }

  /**
   * Account for one `ovsa/session/event`. Returns true when the event should be
   * forwarded to the reducers; a duplicate/out-of-order event is recorded and
   * withheld so the same text/tool effect can never be applied twice. Every
   * accepted event is also queued for the turn consumer; a reducer that applied
   * it calls `consumeEvent(seq)`.
   * @param {{seq?: unknown}} params
   */
  observeEvent(params) {
    const seq = params?.seq;
    if (!isSafeSeq(seq)) {
      // No usable seq: this event cannot be placed. Record it as its own
      // invalid-event loss, without inventing a hole at `expectedSeq` (a valid
      // event may still arrive for that seq and must not be reported missing).
      this._record({ kind: 'invalid-event', expected: this.expectedSeq, reason: 'invalid_event' });
      return false;
    }
    const expected = this.expectedSeq;
    if (seq === expected) {
      this.expectedSeq = seq + 1;
    } else if (seq > expected) {
      this._record({ kind: 'gap', fromSeq: expected, toSeq: seq - 1, reason: 'unannounced' });
      this.expectedSeq = seq + 1;
    } else {
      this._record({ kind: 'out-of-order', seq, expected });
      return false;
    }
    this._bufferEvent(seq, params);
    return true;
  }

  _bufferEvent(seq, params) {
    if (this.pendingEvents.length >= this.bufferLimit) {
      // Bound memory while no consumer is attached. The event still consumed a
      // seq and will not be reduced: mark that seq lost so the turn fails.
      this._record({ kind: 'gap', fromSeq: seq, toSeq: seq, reason: 'pending_overflow' });
      return;
    }
    this.pendingEvents.push({ seq, params });
  }

  /**
   * Drain accepted events waiting for a consumer, in arrival/seq order. The
   * caller feeds them to the turn reducer and calls `consumeEvent(seq)` for each
   * one it applied.
   */
  takePendingEvents() {
    const pending = this.pendingEvents;
    this.pendingEvents = [];
    return pending;
  }

  /** Mark one buffered event as applied by a reducer (or otherwise handled). */
  consumeEvent(seq) {
    const index = this.pendingEvents.findIndex(item => item.seq === seq);
    if (index >= 0) this.pendingEvents.splice(index, 1);
  }

  /**
   * Events still unconsumed when a turn ends are losses: no reducer ever
   * applied them. Records one `processing_failed` gap per event and clears the
   * buffer. Returns the number of events converted.
   */
  failPendingEvents(reason = 'processing_failed') {
    const pending = this.takePendingEvents();
    for (const item of pending) {
      this._record({ kind: 'gap', fromSeq: item.seq, toSeq: item.seq, reason });
    }
    return pending.length;
  }

  /**
   * Account for one `ovsa/session/gap` (inclusive, 1-based range, not
   * consuming a seq). A malformed notification is a protocol error: it records
   * an invalid-gap loss and does not move `expectedSeq` or invent a missing seq.
   * @param {{fromSeq?: unknown, toSeq?: unknown, reason?: unknown}} params
   */
  observeGap(params) {
    const fromSeq = params?.fromSeq;
    const toSeq = params?.toSeq;
    const reason = typeof params?.reason === 'string' && params.reason !== '' ? params.reason : 'unknown';
    if (!isSafeSeq(fromSeq) || !isSafeSeq(toSeq) || fromSeq > toSeq) {
      this._record({ kind: 'invalid-gap', expected: this.expectedSeq, reason: 'invalid_gap' });
      return;
    }
    const expected = this.expectedSeq;
    if (fromSeq > expected) {
      // The sender declared a later range but left an unannounced hole before
      // it: both the hole and the declared range are lost.
      this._record({ kind: 'gap', fromSeq: expected, toSeq: fromSeq - 1, reason: 'unannounced' });
      this._record({ kind: 'gap', fromSeq, toSeq, reason });
      this.expectedSeq = toSeq + 1;
      return;
    }
    if (toSeq >= expected) {
      // F <= expected <= T: the part already consumed is not lost again, but
      // the gap still contradicts a delivered seq; any uncovered tail is lost.
      this._record({ kind: 'gap', fromSeq: expected, toSeq, reason });
      this.expectedSeq = toSeq + 1;
      return;
    }
    // Entirely before the expected seq: a late/duplicate gap. Record the
    // inconsistency without letting it move the stream backwards.
    this._record({ kind: 'out-of-order', seq: fromSeq, expected, reason: 'stale_gap' });
  }

  /**
   * A valid event was delivered but a listener threw while reducing it. The
   * seq is already consumed; mark it lost so the turn fails with a gap error
   * instead of reducing a half-applied event.
   */
  recordProcessingFailure(seq) {
    if (Number.isSafeInteger(seq)) {
      const index = this.pendingEvents.findIndex(item => item.seq === seq);
      if (index >= 0) this.pendingEvents.splice(index, 1);
    }
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this._record({ kind: 'gap', fromSeq: seq, toSeq: seq, reason: 'processing_failed' });
  }
}
