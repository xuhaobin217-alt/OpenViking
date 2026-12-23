// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH adapter's own durable session ledger: which session a task scope
// owns and which lease attempt may change it. It lives in its own SQLite file
// under the daemon's data directory (never in the OVSA Core database), so
// Core keeps no DSH-specific state and DSH session semantics stay in the
// adapter. The router's global session is generic Core state and is not
// stored here.
//
// One row per scope; `owner` names the writer allowed to change the row (a
// worker lease attempt), and every write is a compare-and-set on it, so a
// retired attempt or a finished turn cannot resurrect its session.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function number(value) {
  return typeof value === 'bigint' ? Number(value) : value;
}

function rowToScope(row) {
  if (!row) return null;
  return {
    scopeKey: row.scope_key,
    kind: row.kind,
    taskId: row.task_id,
    sessionId: row.session_id,
    runtime: row.runtime,
    policyHash: row.policy_hash,
    epoch: number(row.epoch) || 0,
    owner: row.owner,
    generation: number(row.generation) || 0,
    sessionReady: Boolean(row.session_id) && row.session_ready !== 0,
    syncedThroughSeq: number(row.synced_through_seq) || 0,
    updatedAtMs: number(row.updated_at_ms) || 0,
  };
}

// Where the DSH ledger file lives for a daemon data directory. The daemon's
// Core database is `<dataDir>/<name>.sqlite3`; the ledger keeps the same
// directory and database base name so test databases created side by side in
// one directory never share a ledger by accident.
export function dshSessionLedgerPath(storeDatabasePath) {
  if (typeof storeDatabasePath !== 'string' || !storeDatabasePath) {
    throw new TypeError('a DSH session ledger needs the store database path');
  }
  if (storeDatabasePath === ':memory:') return ':memory:';
  const dir = path.dirname(storeDatabasePath);
  const base = path.basename(storeDatabasePath, path.extname(storeDatabasePath));
  return path.join(dir, `${base}.dsh-session-ledger.sqlite3`);
}

export class DshSessionLedger {
  constructor({
    databasePath = ':memory:',
    legacyDatabasePath = null,
    logger = null,
  } = {}) {
    if (typeof databasePath !== 'string' || !databasePath) {
      throw new TypeError('a DSH session ledger needs a database path');
    }
    this.databasePath = databasePath;
    this.logger = logger;
    this.closed = false;
    if (databasePath !== ':memory:') {
      fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    }
    try {
      this.db = new DatabaseSync(databasePath);
    } catch (error) {
      throw new Error(`dsh session ledger ${databasePath} cannot be opened: ${error.message}`, { cause: error });
    }
    try {
      if (databasePath !== ':memory:') {
        try { fs.chmodSync(databasePath, 0o600); } catch {}
      }
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = FULL');
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.migrate({ legacyDatabasePath });
      this.prepare();
    } catch (error) {
      try { this.db.close(); } catch {}
      this.closed = true;
      if (error instanceof Error && error.message.startsWith('dsh session ledger')) throw error;
      throw new Error(`dsh session ledger ${databasePath} is unreadable or corrupt: ${error.message}`, { cause: error });
    }
  }

  migrate({ legacyDatabasePath = null } = {}) {
    const existing = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_ledger'").get();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS session_ledger (
        scope_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        task_id TEXT,
        session_id TEXT,
        runtime TEXT,
        policy_hash TEXT,
        epoch INTEGER NOT NULL DEFAULT 0,
        owner TEXT,
        generation INTEGER NOT NULL DEFAULT 0,
        session_ready INTEGER NOT NULL DEFAULT 0,
        synced_through_seq INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    if (existing) return; // a ledger we already created; never re-import over live rows
    // One-time import of task rows a previous daemon persisted in Core's
    // `session_ledger` table. Router rows are not imported: the router's
    // session stays in Core's generic meta state, which is its authority.
    if (!legacyDatabasePath || legacyDatabasePath === ':memory:' || this.databasePath === ':memory:') return;
    if (this.db.prepare("SELECT value FROM ledger_meta WHERE key = 'legacy-task-ledger-imported'").get()) return;
    if (!fs.existsSync(legacyDatabasePath)) return;
    let legacy = null;
    try {
      legacy = new DatabaseSync(legacyDatabasePath);
      const table = legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_ledger'").get();
      if (!table) return;
      const rows = legacy.prepare("SELECT * FROM session_ledger WHERE kind = 'task'").all();
      if (rows.length === 0) return;
      this.transaction(() => {
        const insert = this.db.prepare(`
          INSERT OR REPLACE INTO session_ledger(
            scope_key, kind, task_id, session_id, runtime, policy_hash, epoch,
            owner, generation, session_ready, synced_through_seq, updated_at_ms
          ) VALUES (?, 'task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const row of rows) {
          insert.run(
            row.scope_key, row.task_id, row.session_id, row.runtime, row.policy_hash,
            number(row.epoch) || 0, row.owner, number(row.generation) || 0,
            row.session_ready === null || row.session_ready === undefined ? 0 : row.session_ready,
            number(row.synced_through_seq) || 0, number(row.updated_at_ms) || 0,
          );
        }
        this.db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('legacy-task-ledger-imported', '1')").run();
      });
      this.logger?.info?.('dsh_session_ledger_migrated', { rows: rows.length, from: legacyDatabasePath, to: this.databasePath });
    } catch (error) {
      // Import is a best-effort upgrade path; a legacy database we cannot read
      // (for example a read-only old file) must not prevent a fresh ledger.
      this.logger?.warn?.('dsh_session_ledger_migration_failed', {
        from: legacyDatabasePath, error: error?.message ?? String(error),
      });
    } finally {
      try { legacy?.close(); } catch {}
    }
  }

  prepare() {
    this.getStatement = this.db.prepare('SELECT * FROM session_ledger WHERE scope_key = ?');
    this.claimStatement = this.db.prepare(`
      INSERT INTO session_ledger(
        scope_key, kind, task_id, session_id, runtime, policy_hash, epoch,
        owner, generation, session_ready, synced_through_seq, updated_at_ms
      ) VALUES (?, ?, ?, NULL, NULL, NULL, 0, ?, 1, 0, 0, ?)
      ON CONFLICT(scope_key) DO UPDATE SET
        owner = excluded.owner,
        generation = session_ledger.generation + 1,
        updated_at_ms = excluded.updated_at_ms
    `);
    this.updateStatement = this.db.prepare(`
      UPDATE session_ledger SET
        session_id = ?, runtime = ?, policy_hash = ?, epoch = ?,
        session_ready = ?, synced_through_seq = ?, updated_at_ms = ?
      WHERE scope_key = ? AND owner = ?
    `);
    this.advanceAcceptanceStatement = this.db.prepare(`
      UPDATE session_ledger SET
        synced_through_seq = MAX(synced_through_seq, ?), updated_at_ms = ?
      WHERE scope_key = ? AND owner = ?
    `);
    this.markUnresumableStatement = this.db.prepare(`
      UPDATE session_ledger SET session_ready = 0, updated_at_ms = ?
      WHERE scope_key = ? AND owner = ?
    `);
    this.clearStatement = this.db.prepare(`
      UPDATE session_ledger SET
        session_id = NULL, session_ready = 0, synced_through_seq = 0, updated_at_ms = ?
      WHERE scope_key = ? AND owner = ?
    `);
    this.deleteScopeStatement = this.db.prepare('DELETE FROM session_ledger WHERE scope_key = ?');
    this.deleteOwnedStatement = this.db.prepare('DELETE FROM session_ledger WHERE scope_key = ? AND owner = ?');
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  getScopedSession(scopeKey) {
    if (typeof scopeKey !== 'string' || !scopeKey) throw new TypeError('session scope key is required');
    return rowToScope(this.getStatement.get(scopeKey));
  }

  // Take write ownership of one scope. The session fields are left as they
  // are: claiming says who may write next, not which session is current.
  claimScopedSession({ scopeKey, kind, taskId = null, owner }) {
    if (typeof scopeKey !== 'string' || !scopeKey) throw new TypeError('session scope key is required');
    if (!['router', 'task'].includes(kind)) throw new TypeError(`unknown session scope kind ${kind}`);
    if (typeof owner !== 'string' || !owner) throw new TypeError('session scope owner is required');
    if (kind === 'task' && (typeof taskId !== 'string' || !taskId)) {
      throw new TypeError('a task session scope needs a task id');
    }
    return this.transaction(() => {
      const existing = this.getStatement.get(scopeKey);
      if (existing && (existing.kind !== kind
        || (kind === 'task' && existing.task_id !== taskId))) {
        throw new TypeError(`session scope ${scopeKey} already belongs to ${existing.kind}`);
      }
      this.claimStatement.run(scopeKey, kind, taskId, owner, Date.now());
      const row = this.getStatement.get(scopeKey);
      return { scopeKey, kind, taskId, owner, generation: number(row?.generation) || 0, created: !existing };
    });
  }

  publishScopedSession(claim, {
    sessionId, runtime, policyHash, epoch = 0, sessionReady = true, syncedThroughSeq = 0,
  }) {
    if (!claim?.scopeKey || !claim?.owner) throw new TypeError('a scoped session write needs its claim');
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('a scoped session needs a session id');
    const result = this.updateStatement.run(
      sessionId, runtime ?? null, policyHash ?? null, epoch,
      sessionReady ? 1 : 0, syncedThroughSeq, Date.now(), claim.scopeKey, claim.owner,
    );
    return result.changes > 0;
  }

  advanceScopedSessionAcceptance(claim, acceptedThroughSeq) {
    if (!claim?.scopeKey || !claim?.owner) throw new TypeError('a scoped session write needs its claim');
    if (!Number.isSafeInteger(acceptedThroughSeq) || acceptedThroughSeq < 0) {
      throw new TypeError('accepted session cursor is invalid');
    }
    return this.advanceAcceptanceStatement.run(
      acceptedThroughSeq, Date.now(), claim.scopeKey, claim.owner,
    ).changes > 0;
  }

  markScopedSessionUnresumable(claim) {
    if (!claim?.scopeKey || !claim?.owner) throw new TypeError('a scoped session write needs its claim');
    return this.markUnresumableStatement.run(Date.now(), claim.scopeKey, claim.owner).changes > 0;
  }

  clearScopedSession(claim) {
    if (!claim?.scopeKey || !claim?.owner) throw new TypeError('a scoped session write needs its claim');
    return this.clearStatement.run(Date.now(), claim.scopeKey, claim.owner).changes > 0;
  }

  // Drop a scope entirely, whatever owner it has. Used when a task moves off
  // DSH and its native session is retired; the next claim starts a new row.
  deleteScopedSession(scopeKey) {
    if (typeof scopeKey !== 'string' || !scopeKey) throw new TypeError('session scope key is required');
    return this.deleteScopeStatement.run(scopeKey).changes > 0;
  }

  // Delete the row this owner's claim created, and only that row: a later
  // claim has a different owner and keeps its row. Used when a lease that
  // never ran must not turn an old task's projection into an authoritative
  // empty row.
  deleteOwnedScopedSession({ scopeKey, owner } = {}) {
    if (typeof scopeKey !== 'string' || !scopeKey) throw new TypeError('session scope key is required');
    if (typeof owner !== 'string' || !owner) throw new TypeError('session scope owner is required');
    return this.deleteOwnedStatement.run(scopeKey, owner).changes > 0;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { this.db.close(); } catch {}
  }
}
