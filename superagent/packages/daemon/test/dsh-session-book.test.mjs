// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one session ledger and the lease registry over it: a router scope and
// one scope per task, each changed only by its current owner.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { DshSessionBook, routerScope, taskScope } from '../src/dsh-session-book.mjs';
import { DshSessionLedger } from '../src/dsh-session-ledger.mjs';
import { removeTempDir } from './safe-rm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function fakeClient() {
  const client = {
    leases: [],
    lease(spec) {
      const attempt = `attempt-${client.leases.length + 1}`;
      const lease = {
        spec, attempt, sessionId: `session-${client.leases.length + 1}`,
        state: 'new', released: 0,
        async open() { lease.state = 'open'; return { sessionId: lease.sessionId }; },
        async resume(sessionId) { lease.sessionId = sessionId; lease.state = 'open'; return { sessionId }; },
        async release() { lease.released += 1; lease.state = 'sealed'; },
      };
      client.leases.push(lease);
      return lease;
    },
  };
  return client;
}

describe('session scopes', () => {
  it('keys the router once and every task by its stable id', () => {
    assert.deepEqual(routerScope(), { kind: 'router', taskId: null, key: 'router' });
    assert.deepEqual(taskScope('t12'), { kind: 'task', taskId: 't12', key: 'task:t12' });
    assert.notEqual(taskScope('t12').key, taskScope('t13').key);
    assert.throws(() => taskScope(''), /non-empty task id/);
    assert.throws(() => taskScope('a\u0000b'), /NUL/);
  });
});

describe('the durable ledger', () => {
  let directory;
  let store;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-session-book-'));
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
  });

  afterEach(() => {
    try { store.close(); } catch {}
    removeTempDir(directory);
  });

  it('publishes each scope under its own owner and keeps the scopes apart', () => {
    const ledger = new DshSessionLedger({ databasePath: path.join(directory, 'ledger.sqlite3') });
    try {
      const router = ledger.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'runtime-a' });
      assert.equal(router.generation, 1);
      assert.equal(ledger.publishScopedSession(router, {
        sessionId: 'router-session', runtime: 'dsh', policyHash: 'policy', epoch: 1,
      }), true);

      const taskA = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'attempt-a' });
      const taskB = ledger.claimScopedSession({ scopeKey: 'task:t2', kind: 'task', taskId: 't2', owner: 'attempt-b' });
      assert.equal(ledger.publishScopedSession(taskA, { sessionId: 'shared-id' }), true);
      assert.equal(ledger.publishScopedSession(taskB, { sessionId: 'shared-id' }), true);

      assert.equal(ledger.getScopedSession('task:t1').sessionId, 'shared-id');
      assert.equal(ledger.getScopedSession('task:t2').sessionId, 'shared-id');
      assert.equal(ledger.getScopedSession('router').sessionId, 'router-session');
      // A task claim does not touch the router row, and the same native id can
      // belong to both task scopes without one overwriting the other.
      assert.equal(ledger.getScopedSession('task:t1').kind, 'task');
      // The router's shared session stays generic Core state, never in this
      // DSH-owned ledger file.
      assert.equal(store.getGlobalSession().sessionId, null);
    } finally {
      ledger.close();
    }
  });

  it('lets only the current owner write, so a stale turn cannot clear a newer session', () => {
    const ledger = new DshSessionLedger({ databasePath: ':memory:' });
    try {
      const first = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-1' });
      assert.equal(ledger.publishScopedSession(first, { sessionId: 'session-1' }), true);

      const second = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-2' });
      assert.equal(second.generation, 2);
      assert.equal(ledger.publishScopedSession(first, { sessionId: 'stale' }), false,
        'the replaced turn cannot publish');
      assert.equal(ledger.clearScopedSession(first), false,
        'the replaced turn cannot clear');
      assert.equal(ledger.getScopedSession('task:t1').sessionId, 'session-1');

      assert.equal(ledger.publishScopedSession(second, { sessionId: 'session-2' }), true);
      assert.equal(ledger.clearScopedSession(second), true);
      assert.equal(ledger.getScopedSession('task:t1').sessionId, null);
      assert.equal(ledger.getScopedSession('task:t1').sessionReady, false);
    } finally {
      ledger.close();
    }
  });

  it('advances the acceptance watermark monotonically under the owner', () => {
    const ledger = new DshSessionLedger({ databasePath: ':memory:' });
    try {
      const claim = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'turn-1' });
      ledger.publishScopedSession(claim, { sessionId: 's', runtime: 'dsh', epoch: 1 });
      assert.equal(ledger.advanceScopedSessionAcceptance(claim, 7), true);
      assert.equal(ledger.advanceScopedSessionAcceptance(claim, 4), true);
      assert.equal(ledger.getScopedSession('task:t1').syncedThroughSeq, 7);
      assert.equal(ledger.advanceScopedSessionAcceptance({ ...claim, owner: 'gone' }, 9), false);
    } finally {
      ledger.close();
    }
  });

  it('migrates task rows a previous daemon stored in Core session_ledger', () => {
    // A 0.5.x daemon kept task scopes in Core's `session_ledger` table. On the
    // first open of the DSH ledger, those task rows move over; the router row
    // is generic Core state and is left to the Core meta keys.
    const database = path.join(directory, 'legacy.sqlite3');
    const legacy = new DatabaseSync(database);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE session_ledger (
        scope_key TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT,
        session_id TEXT, runtime TEXT, policy_hash TEXT, epoch INTEGER NOT NULL DEFAULT 0,
        owner TEXT, generation INTEGER NOT NULL DEFAULT 0,
        session_ready INTEGER NOT NULL DEFAULT 0, synced_through_seq INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO meta(key, value) VALUES ('global_session_id', 'old-router')").run();
    legacy.prepare(`
      INSERT INTO session_ledger(scope_key, kind, task_id, session_id, runtime, policy_hash,
        epoch, owner, generation, session_ready, synced_through_seq, updated_at_ms)
      VALUES ('task:t1', 'task', 't1', 'legacy-task-session', 'dsh', NULL, 0,
        'old-attempt', 3, 1, 0, 1)
    `).run();
    legacy.close();

    const migrated = new Store(database, quietLogger);
    try {
      const book = new DshSessionBook({ client: fakeClient(), store: migrated });
      const row = book.taskSession('t1');
      assert.equal(row.sessionId, 'legacy-task-session', 'the task session moved into the DSH ledger');
      assert.equal(row.owner, 'old-attempt');
      assert.equal(row.generation, 3);
      // A retired legacy owner cannot write the migrated row back; the next
      // turn claims it under its own attempt.
      const claim = book.claimTask('t1', 'new-attempt');
      assert.equal(claim.created, false);
      assert.equal(claim.generation, 4);
      assert.equal(book.publishTask(claim, { sessionId: 'new-session' }), true);
      // The router session remains Core's generic global session, read from meta.
      assert.equal(migrated.getGlobalSession().sessionId, 'old-router');
      book.closeLedger();
    } finally {
      migrated.close();
    }
  });

  it('keeps the router write fence on the cognition generation', () => {
    const cognition = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('router-1', 'policy', { epoch: cognition.epoch });
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-2',
      policyHash: 'policy', epoch: cognition.epoch,
    }), true);
    assert.equal(store.getGlobalSession().sessionId, 'router-2');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-2',
      policyHash: 'policy', epoch: cognition.epoch, nativeSessionId: 'native-2',
    }), true);
    assert.equal(store.getNativeSessionId(), 'native-2',
      'the native handle belongs to the current global session');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-0', sessionId: 'stale',
      policyHash: 'policy', epoch: cognition.epoch,
    }), false);
    assert.equal(store.getGlobalSession().sessionId, 'router-2');
    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'dsh', authorityToken: 'token-0', sessionId: 'router-2', epoch: cognition.epoch,
    }), false);
    assert.equal(store.getGlobalSession().sessionReady, true);
  });

  it('a stale publication cannot overwrite a newer cognition generation', () => {
    const first = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('owned', 'policy', { epoch: first.epoch });
    store.bumpCognitionEpoch('dsh', 'token-2');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'stale',
      policyHash: 'policy', epoch: first.epoch,
    }), false, 'publication is fenced on the exact cognition generation');
    assert.equal(store.getGlobalSession().sessionId, null);
  });

  it('re-owns the router session at boot so the next generation can publish and accept', () => {
    const first = store.initializeCognition('dsh', 'token-1');
    store.setGlobalSession('router-1', 'policy', { runtime: 'dsh', epoch: first.epoch });
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-1', sessionId: 'router-1',
      policyHash: 'policy', epoch: first.epoch,
    }), true);
    store.close();

    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    const second = store.initializeCognition('dsh', 'token-2');
    assert.equal(store.publishOwnedSession({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1',
      policyHash: 'policy', epoch: second.epoch,
    }), true, 'the new generation owns the session it inherited');
    assert.equal(store.advanceOwnedSessionAcceptance({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1',
      epoch: second.epoch, acceptedThroughSeq: 7,
    }), true, 'the acceptance watermark keeps persisting after a restart');
    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'dsh', authorityToken: 'token-2', sessionId: 'router-1', epoch: second.epoch,
    }), true, 'a mid-turn stop can still demote the session after a restart');
    assert.equal(store.getGlobalSession().sessionReady, false);
  });

  it('reads the meta keys a downgrade wrote without any ledger migration', () => {
    store.setGlobalSession('before', 'policy-1', { runtime: 'dsh', epoch: 1 });
    // A 0.5.8 daemon knows nothing of any ledger: it writes meta only.
    store.setMetaStatement.run('global_session_id', 'after-downgrade');
    store.setMetaStatement.run('global_policy_hash', 'policy-2');
    store.setMetaStatement.run('global_session_ready', '0');
    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.getGlobalSession().sessionId, 'after-downgrade');
    assert.equal(store.getGlobalSession().sessionReady, false);

    // A downgrade that cleared the session must not be resurrected from any row.
    store.clearGlobalSession();
    store.setMetaStatement.run('global_session_id', 'transient');
    store.setGlobalSession('row-only', 'policy-3');
    store.deleteGlobalSessionStatement.run();
    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.getGlobalSession().sessionId, null);
  });

  it('forgets a whole task scope, not just the session in it', () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client, store });
    const claim = book.claimTask('t1', 'attempt-old');
    assert.equal(book.publishTask(claim, { sessionId: 'retired' }), true);
    assert.equal(book.taskSession('t1').sessionId, 'retired');

    assert.equal(book.forgetTask('t1'), true);
    assert.equal(book.taskSession('t1'), null, 'the row is gone, so a task back on dsh starts fresh');
    const next = book.claimTask('t1', 'attempt-new');
    assert.equal(next.generation, 1, 'the next claim starts a new generation');
    assert.equal(book.taskSession('t1').sessionId, null);
    book.closeLedger();
  });
});

describe('the lease registry', () => {
  it('keeps a router and a task lease for the same owner apart', () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const router = book.createLease(routerScope(), 'router:1', { role: 'router' });
    const task = book.createLease(taskScope('t1'), 't1', { role: 'worker' });
    assert.equal(book.entriesOf(routerScope()).length, 1);
    assert.equal(book.entriesOf(taskScope('t1')).length, 1);
    assert.equal(book.entry(routerScope(), 'router:1'), router);
    assert.equal(book.entry(taskScope('t1'), 't1'), task);
    assert.equal(book.entry(taskScope('t2'), 't2'), null);
    assert.throws(() => book.createLease(routerScope(), 'router:1', {}), /already has a live lease/);
  });

  it('adopts the opened session and releases on close', async () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const entry = book.createLease(taskScope('t1'), 't1', {});
    await entry.lease.open();
    book.adopt(entry, 'resumed-session');
    assert.equal(entry.sessionId, 'resumed-session');
    await book.close(entry);
    assert.equal(book.entry(taskScope('t1'), 't1'), null);
    assert.equal(client.leases[0].released, 1);
  });

  it('drops a lost registry without releasing a lease the process took with it', async () => {
    const client = fakeClient();
    const book = new DshSessionBook({ client });
    const entry = book.createLease(taskScope('t1'), 't1', {});
    await entry.lease.open();
    book.lost();
    assert.equal(book.entries.size, 0);
    assert.equal(client.leases[0].released, 0);
  });

});
