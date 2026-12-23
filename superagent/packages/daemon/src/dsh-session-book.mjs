// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's DSH session book: which session belongs to a task scope and
// which lease holds it. The durable part lives in the DSH adapter's own SQLite
// ledger (`dsh-session-ledger.mjs`), never in the OVSA Core store: it changes
// only through an owner claim, so a replaced runtime or a finished turn cannot
// write its session back. The process part is the registry of live leases.

import { randomUUID } from 'node:crypto';
import { DshSessionLedger, dshSessionLedgerPath } from './dsh-session-ledger.mjs';

const ROUTER_KEY = 'router';

export function routerScope() {
  return Object.freeze({ kind: 'router', taskId: null, key: ROUTER_KEY });
}

export function taskScope(taskId) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new TypeError('a task session scope needs a non-empty task id');
  }
  if (taskId.includes('\u0000')) throw new TypeError('a task id cannot contain a NUL byte');
  return Object.freeze({ kind: 'task', taskId, key: `task:${taskId}` });
}

function registryKey(scope, owner) {
  return `${scope.key}\u0000${owner}`;
}

export class DshSessionBook {
  // No ledger path/store means the book is process-only. `store` is only used
  // to derive the default ledger location beside the Core database (and as a
  // close hook so the ledger shuts down with the store).
  constructor({ client, store = null, ledger = null, ledgerPath = null, logger = null } = {}) {
    if (!client || typeof client.lease !== 'function') {
      throw new TypeError('a DSH session book needs a session client');
    }
    this.client = client;
    this.logger = logger;
    this.entries = new Map();
    this.ownsLedger = false;
    if (ledger) {
      this.ledger = ledger;
    } else if (ledgerPath) {
      this.ledger = new DshSessionLedger({ databasePath: ledgerPath, logger });
      this.ownsLedger = true;
    } else if (typeof store?.databasePath === 'string' && store.databasePath) {
      const databasePath = dshSessionLedgerPath(store.databasePath);
      this.ledger = new DshSessionLedger({
        databasePath,
        legacyDatabasePath: store.databasePath === ':memory:' ? null : store.databasePath,
        logger,
      });
      this.ownsLedger = true;
    } else {
      this.ledger = null;
    }
    if (this.ownsLedger && typeof store?.onClose === 'function') {
      store.onClose(() => this.closeLedger());
    }
  }

  // Close the ledger this book owns. Live leases are released by their owners
  // (or by the worker/executor shutdown); the store close hook calls this too.
  closeLedger() {
    if (!this.ownsLedger) return;
    this.ledger?.close?.();
  }

// must both keep a lease.
  createLease(scope, owner, spec) {
    if (!scope?.key) throw new TypeError('a DSH session book needs a scope');
    if (typeof owner !== 'string' || owner === '') throw new TypeError('a DSH session book needs an owner');
    const key = registryKey(scope, owner);
    if (this.entries.has(key)) throw new Error(`scope ${scope.key} already has a live lease for ${owner}`);
    const lease = this.client.lease(spec);
    const entry = {
      scope, owner, lease, attempt: lease.attempt ?? lease.sessionId ?? null, sessionId: lease.sessionId,
    };
    this.entries.set(key, entry);
    return entry;
  }

  entry(scope, owner) {
    return this.entries.get(registryKey(scope, owner)) ?? null;
  }

  entriesOf(scope) {
    return [...this.entries.values()].filter(entry => entry.scope.key === scope.key);
  }

  adopt(entry, sessionId) {
    if (!entry) return null;
    entry.sessionId = sessionId;
    return entry;
  }

  async close(entry) {
    if (!entry) return;
    const key = registryKey(entry.scope, entry.owner);
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    await entry.lease.release().catch((error) => {
      this.logger?.warn?.('dsh_session_book_release_failed', {
        scope: entry.scope.key, error: error?.message ?? String(error),
      });
    });
  }

  lost() {
    this.entries.clear();
  }

  forget(entry) {
    if (!entry) return;
    const key = registryKey(entry.scope, entry.owner);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  async closeKind(kind) {
    const entries = [...this.entries.values()].filter(entry => entry.scope.kind === kind);
    for (const entry of entries) this.entries.delete(registryKey(entry.scope, entry.owner));
    await Promise.allSettled(entries.map(entry => entry.lease.release()));
  }

  taskSession(taskId) {
    return this.ledger?.getScopedSession?.(taskScope(taskId).key) ?? null;
  }

// writes fail the compare-and-set, so a stale turn cannot clear or replace a
  claimTask(taskId, owner) {
    if (!this.ledger) return null;
    if (typeof owner !== 'string' || owner === '') return null;
    const scope = taskScope(taskId);
    return this.ledger.claimScopedSession({
      scopeKey: scope.key, kind: scope.kind, taskId: scope.taskId, owner,
    });
  }

  publishTask(claim, { sessionId, runtime = 'dsh', policyHash = null, epoch = 0 }) {
    if (!claim || !this.ledger) return false;
    return this.ledger.publishScopedSession(claim, {
      sessionId, runtime, policyHash, epoch, sessionReady: true, syncedThroughSeq: 0,
    });
  }

// A failed turn records nothing to resume; `stopped` never calls this.
  clearTask(claim) {
    if (!claim || !this.ledger) return false;
    return this.ledger.clearScopedSession(claim);
  }

// Undo a claim whose lease never ran: only the row this claim created is
  releaseTaskClaim(claim) {
    if (!claim?.created || !this.ledger) return false;
    return this.ledger.deleteOwnedScopedSession({ scopeKey: claim.scopeKey, owner: claim.owner });
  }

// runtime: its dsh session must not be resumed if it ever comes back.
  forgetTask(taskId) {
    return this.ledger?.deleteScopedSession(taskScope(taskId).key) ?? false;
  }

  // A task's fixed Worker policy changed: the session recorded under the old
  // policy must not be resumed. Claim the row under a fresh owner and clear
  // its session (owner CAS), leaving the authoritative empty row a failed
  // turn leaves: the next turn opens a new session, and a late write from the
  // old owner cannot put the retired session back.
  resetTask(taskId, owner = `policy:${randomUUID()}`) {
    const claim = this.claimTask(taskId, owner);
    if (!claim) return false;
    return this.clearTask(claim);
  }
}
