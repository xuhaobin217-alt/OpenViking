// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH adapter's own session ledger: an independent SQLite file beside the
// Core database, its owner compare-and-set, restart recovery, corrupt-file
// errors, and multi-worker concurrent access. Core's store keeps no DSH table.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { DshSessionLedger, dshSessionLedgerPath } from '../src/dsh-session-ledger.mjs';
import { removeTempDir } from './safe-rm.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

describe('DSH session ledger file', () => {
  let directory;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-ledger-'));
  });

  afterEach(() => {
    removeTempDir(directory);
  });

  it('derives its own database file beside the Core database and keeps Core free of the table', () => {
    const storePath = path.join(directory, 'state.sqlite3');
    const ledgerPath = dshSessionLedgerPath(storePath);
    assert.equal(ledgerPath, path.join(directory, 'state.dsh-session-ledger.sqlite3'));
    assert.equal(dshSessionLedgerPath(':memory:'), ':memory:');

    const store = new Store(storePath, quietLogger);
    try {
      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((row) => row.name);
      assert.equal(tables.includes('session_ledger'), false, 'Core owns no session_ledger table');
      const ledger = new DshSessionLedger({ databasePath: ledgerPath });
      try {
        const claim = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'a1' });
        assert.equal(ledger.publishScopedSession(claim, { sessionId: 'session-1' }), true);
      } finally {
        ledger.close();
      }
      assert.equal(fs.existsSync(ledgerPath), true, 'the ledger file exists beside the Core database');
      // The task row is readable after reopening, independently of Core.
      const reopened = new DshSessionLedger({ databasePath: ledgerPath });
      try {
        assert.equal(reopened.getScopedSession('task:t1').sessionId, 'session-1');
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });

  it('recovers rows across a close and reopen and is idempotent on close', () => {
    const file = path.join(directory, 'ledger.sqlite3');
    const first = new DshSessionLedger({ databasePath: file });
    const claim = first.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'attempt-1' });
    assert.equal(first.publishScopedSession(claim, { sessionId: 'session-1', runtime: 'dsh' }), true);
    first.close();
    first.close(); // idempotent

    const second = new DshSessionLedger({ databasePath: file });
    try {
      const row = second.getScopedSession('task:t1');
      assert.equal(row.sessionId, 'session-1');
      assert.equal(row.owner, 'attempt-1');
      assert.equal(row.generation, 1);
      // A restarted attempt claims the next generation; the old one cannot write.
      const next = second.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'attempt-2' });
      assert.equal(next.generation, 2);
      assert.equal(second.publishScopedSession(claim, { sessionId: 'stale' }), false);
      assert.equal(second.publishScopedSession(next, { sessionId: 'session-2' }), true);
    } finally {
      second.close();
    }
  });

  it('reports a corrupt ledger file with a clear error naming the file', () => {
    const file = path.join(directory, 'broken.dsh-session-ledger.sqlite3');
    fs.writeFileSync(file, 'not a sqlite database at all, just text bytes');
    assert.throws(
      () => new DshSessionLedger({ databasePath: file }),
      (error) => {
        assert.match(error.message, /dsh session ledger/);
        assert.match(error.message, /broken\.dsh-session-ledger\.sqlite3/);
        assert.match(error.message, /unreadable or corrupt/);
        return true;
      },
    );
  });

  it('fails clearly when the ledger path is not writable', () => {
    const missingParent = path.join(directory, 'nested', 'dir', 'ledger.sqlite3');
    const ledger = new DshSessionLedger({ databasePath: missingParent });
    try {
      assert.equal(ledger.getScopedSession('task:t1'), null);
    } finally {
      ledger.close();
    }
    // A directory where the database file should be cannot be opened.
    const asDirectory = path.join(directory, 'directory-as-ledger.sqlite3');
    fs.mkdirSync(asDirectory);
    assert.throws(
      () => new DshSessionLedger({ databasePath: asDirectory }),
      /dsh session ledger .*cannot be opened/,
    );
  });

  it('lets two workers share one ledger file with compare-and-set on the owner', () => {
    const file = path.join(directory, 'shared.sqlite3');
    const workerA = new DshSessionLedger({ databasePath: file });
    const workerB = new DshSessionLedger({ databasePath: file });
    try {
      const claimA = workerA.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'worker-a' });
      assert.equal(claimA.created, true);
      assert.equal(workerA.publishScopedSession(claimA, { sessionId: 'from-a' }), true);

      // Worker B sees the committed row and takes ownership with the next generation.
      assert.equal(workerB.getScopedSession('task:t1').sessionId, 'from-a');
      const claimB = workerB.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'worker-b' });
      assert.equal(claimB.created, false);
      assert.equal(claimB.generation, 2);

      // A's stale claim can neither publish nor clear B's row.
      assert.equal(workerA.publishScopedSession(claimA, { sessionId: 'stale-a' }), false);
      assert.equal(workerA.clearScopedSession(claimA), false);
      assert.equal(workerB.getScopedSession('task:t1').sessionId, 'from-a');

      assert.equal(workerB.publishScopedSession(claimB, { sessionId: 'from-b' }), true);
      assert.equal(workerA.getScopedSession('task:t1').sessionId, 'from-b');
      assert.equal(workerB.clearScopedSession(claimB), true);
      assert.equal(workerA.getScopedSession('task:t1').sessionId, null);
    } finally {
      workerA.close();
      workerB.close();
    }
  });

  it('imports legacy Core task rows once and never overwrites rows it already owns', () => {
    const corePath = path.join(directory, 'legacy.sqlite3');
    const core = new DatabaseSync(corePath);
    core.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE session_ledger (
        scope_key TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT,
        session_id TEXT, runtime TEXT, policy_hash TEXT, epoch INTEGER NOT NULL DEFAULT 0,
        owner TEXT, generation INTEGER NOT NULL DEFAULT 0,
        session_ready INTEGER NOT NULL DEFAULT 0, synced_through_seq INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO session_ledger(scope_key, kind, task_id, session_id, runtime, policy_hash,
        epoch, owner, generation, session_ready, synced_through_seq, updated_at_ms)
      VALUES ('task:t1', 'task', 't1', 'legacy-session', 'dsh', NULL, 0, 'old', 2, 1, 0, 1);
    `);
    core.close();

    const ledgerPath = dshSessionLedgerPath(corePath);
    const first = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: corePath });
    try {
      assert.equal(first.getScopedSession('task:t1').sessionId, 'legacy-session');
      const claim = first.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'new' });
      assert.equal(claim.generation, 3);
      assert.equal(first.publishScopedSession(claim, { sessionId: 'new-session' }), true);
    } finally {
      first.close();
    }

    // A later open must not re-import the old row over the newer session.
    const second = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: corePath });
    try {
      assert.equal(second.getScopedSession('task:t1').sessionId, 'new-session');
    } finally {
      second.close();
    }
  });

  it('retries a legacy import that failed transiently and keeps live rows authoritative', () => {
    const ledgerPath = path.join(directory, 'state.dsh-session-ledger.sqlite3');
    const legacyPath = path.join(directory, 'core.sqlite3');
    // First open: the legacy path is not a database, so the import fails and
    // nothing is marked imported. The new ledger itself is still created.
    fs.writeFileSync(legacyPath, 'not a sqlite database');
    const first = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: legacyPath });
    assert.equal(first.getScopedSession('task:t1'), null);
    first.close();

    // The legacy database becomes readable (e.g. a transient busy/corrupt
    // copy was repaired). Reopening must retry the import.
    fs.rmSync(legacyPath);
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE session_ledger (
        scope_key TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT, session_id TEXT,
        runtime TEXT, policy_hash TEXT, epoch INTEGER, owner TEXT, generation INTEGER,
        session_ready INTEGER, synced_through_seq INTEGER, updated_at_ms INTEGER
      );
      INSERT INTO session_ledger VALUES
        ('task:t1', 'task', 't1', 'legacy-session', 'dsh', NULL, 0, 'old', 2, 1, 0, 1);
    `);
    legacy.close();

    const second = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: legacyPath });
    try {
      assert.equal(second.getScopedSession('task:t1').sessionId, 'legacy-session');
      const marker = second.db.prepare("SELECT value FROM ledger_meta WHERE key = 'legacy-task-ledger-imported'").get();
      assert.equal(marker?.value, '1');
    } finally {
      second.close();
    }

    // An existing live row is never overwritten by a later retry of the same
    // legacy rows: force the import gate open again after publishing a newer
    // session under a fresh owner claim.
    const third = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: legacyPath });
    try {
      const claim = third.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'fresh-owner' });
      assert.equal(third.publishScopedSession(claim, { sessionId: 'live-session' }), true);
    } finally {
      third.close();
    }
    const fourth = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: legacyPath });
    try {
      fourth.db.prepare("DELETE FROM ledger_meta WHERE key = 'legacy-task-ledger-imported'").run();
    } finally {
      fourth.close();
    }
    const fifth = new DshSessionLedger({ databasePath: ledgerPath, legacyDatabasePath: legacyPath });
    try {
      // Reopen retried the legacy rows with INSERT OR IGNORE; the live row wins.
      assert.equal(fifth.getScopedSession('task:t1').sessionId, 'live-session');
    } finally {
      fifth.close();
    }
  });

  it('keeps the router and task scopes separate and validates claim input', () => {
    const ledger = new DshSessionLedger({ databasePath: ':memory:' });
    try {
      assert.equal(ledger.getScopedSession('task:t1'), null);
      assert.throws(() => ledger.claimScopedSession({ scopeKey: '', kind: 'task', taskId: 't1', owner: 'a' }), /scope key/);
      assert.throws(() => ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', owner: 'a' }), /task id/);
      assert.throws(() => ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'other', taskId: 't1', owner: 'a' }), /unknown session scope kind/);
      assert.throws(() => ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: '' }), /owner is required/);

      const router = ledger.claimScopedSession({ scopeKey: 'router', kind: 'router', owner: 'runtime-a' });
      ledger.publishScopedSession(router, { sessionId: 'router-session' });
      const task = ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't1', owner: 'attempt-a' });
      ledger.publishScopedSession(task, { sessionId: 'task-session' });
      assert.equal(ledger.getScopedSession('router').sessionId, 'router-session');
      assert.equal(ledger.getScopedSession('task:t1').sessionId, 'task-session');
      // A scope key already owned by another kind/task is refused.
      assert.throws(
        () => ledger.claimScopedSession({ scopeKey: 'task:t1', kind: 'task', taskId: 't2', owner: 'attempt-b' }),
        /already belongs to/,
      );
    } finally {
      ledger.close();
    }
  });
});
