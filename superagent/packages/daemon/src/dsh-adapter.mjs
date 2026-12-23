// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH host adapter: everything the daemon needs for the one shared DSH
// process (SPEC §5.3/§5.4) behind a generic host interface. The daemon only
// calls `start`, `close`, and the option builders; this file owns the client,
// session book, settings migration/endpoint, connection-loss restart policy and
// the DSH-specific runtime-factory options.

import { agentCliCommands } from './agent-clis.mjs';
import { agentToolEnv } from './actions/api.mjs';
import { DshSessionClient } from './dsh-client.mjs';
import { writeDshOverlay } from './dsh-profile.mjs';
import {
  DSH_DEFAULT_MODEL, DSH_PROFILE, dshLaunchArgs, parseDshModel, sanitizeDshEnv,
} from './dsh-runtime.mjs';
import { DshSessionBook } from './dsh-session-book.mjs';
import { DshWorkerPool, dshWorkerConcurrency } from './dsh-worker.mjs';
import { ensureDshSettingsApi } from './dsh-settings-api.mjs';
import { migrateDshSettings } from './dsh-settings-migrate.mjs';
import { safeError } from './logger.mjs';
import { DshLeaseTransport, createDshDriver } from './runtime/drivers/dsh.mjs';

// Factory-time options the generic composition root merges into SessionRuntime:
// the shared client's start bound and its lease transport when the daemon hands
// one over. Other runtimes keep the default per-session process.
export function dshRuntimeFactoryOptions({ definition, backendOptions, runtimeConfig, overrides }) {
  if (definition?.id !== 'dsh') return {};
  const options = {};
  if (!backendOptions.startTimeoutMs && runtimeConfig.dshStartTimeoutMs) {
    options.startTimeoutMs = runtimeConfig.dshStartTimeoutMs;
  }
  if (overrides?.dshClient) {
    options.createTransport = () => new DshLeaseTransport(
      overrides.dshClient,
      overrides.dshClientReady,
      overrides.dshSessions,
    );
  }
  return options;
}

// The task session authority port: the DSH ledger row is authoritative for a
// DSH task (even an empty row, after a failed turn), while the task row's
// native_session stays a projection read by cards and handover.
export function dshTaskSessionPort(sessionBook) {
  return Object.freeze({
    sessionOf(task) {
      return sessionBook?.taskSession?.(task.id) ?? null;
    },
    forgetTask(task) {
      sessionBook?.forgetTask?.(task.id);
    },
    settle({ task, result }) {
      const record = sessionBook?.taskSession?.(task.id) ?? null;
      const ledgerSession = record?.sessionId ?? null;
      return {
        session: result.error ? null : (record ? ledgerSession : result.nativeSession ?? null),
        ran: result.nativeSession ?? ledgerSession ?? task.native_session ?? task.session_id,
      };
    },
  });
}

// The generic worker-runtime adapter over the shared client's lease pool: one
// turn is a lease on the daemon's DSH process (never a CLI process per turn),
// the ledger names the session to resume, and a changed fixed policy clears
// the ledger row under a fresh owner claim.
export function dshWorkerAdapter(options = {}, { config = {}, logger = null } = {}) {
  const client = options.dshClient ?? null;
  const sessionBook = options.sessionBook ?? null;
  const limit = dshWorkerConcurrency(config);
  const pool = client
    ? new DshWorkerPool({
      client, config, limit, logger, book: sessionBook,
      ensureClient: typeof options.ensureClient === 'function' ? options.ensureClient : null,
    })
    : null;
  return {
    runtime: 'dsh',
    pool,
    limit,
    sessionOf(task) { return sessionBook?.taskSession?.(task.id) ?? null; },
    resetSession(task) { sessionBook?.resetTask?.(task.id); },
    sessionState() { return 'kept'; },
    startTurn(context) {
      if (!pool) throw new Error('a dsh task requires the daemon DSH client');
      return pool.start(context);
    },
    async close() { await pool?.close(); },
  };
}

// Attach the DSH host to one daemon instance. Compatibility accessors are
// installed on the daemon so existing seams (`daemon.createDshClient`,
// `daemon.dshClient`, `daemon.dshMigrated`, ...) keep working; the daemon's own
// source only drives the returned generic host facade.
export function attachDshRuntime(daemon) {
  const state = {
    client: null,
    start: null,
    migrated: false,
    restarts: 0,
    sessions: null,
    settingsApi: null,
  };

  function createClient() {
    const patchPath = writeDshOverlay({ dataDir: daemon.config.dataDir });
    const env = sanitizeDshEnv(process.env, {
      ...daemon.config,
      profile: daemon.config.connectors?.includes('lark') ? daemon.config.profile : '',
      actions: agentToolEnv(daemon.config, ''),
      cliBins: agentCliCommands(daemon.config).map(({ bin }) => bin),
    });
    for (const key of Object.keys(env)) if (/^PERSONAL_AGENT_/i.test(key)) delete env[key];
    // Process-level defaults; each session selects its own route before its
    // first turn (SPEC §5.1), so this only has to be a servable route.
    const { provider, model } = parseDshModel(DSH_DEFAULT_MODEL);
    return new DshSessionClient({
      launch: {
        bin: daemon.config.dshBin || 'dsh',
        args: dshLaunchArgs({ profile: DSH_PROFILE, patchPath }),
        cwd: daemon.config.workspace,
        env,
      },
      handshake: { cwd: daemon.config.workspace, provider, model },
      logger: daemon.logger.child({ component: 'dsh' }),
      timeouts: { startTimeoutMs: daemon.config.dshStartTimeoutMs ?? 30_000 },
      recycleSealedSessions: daemon.config.dshRecycleSealedSessions,
    });
  }

  // Start the shared client once and, still before the first lease, migrate the
  // instance's model routes into the sdk-preset profile (SPEC §5.9). The boot
  // path and the engine's first lease share one start.
  async function ensureSettingsEndpoint() {
    state.settingsApi = await ensureDshSettingsApi({
      current: state.settingsApi, client: state.client, config: daemon.config,
      logger: daemon.logger.child({ component: 'dsh-settings-api' }),
    });
    return state.settingsApi;
  }

  async function ensureClient() {
    if (daemon.shuttingDown) throw new Error('daemon is stopping');
    state.client ??= daemon.createDshClient();
    if (state.client.running && state.migrated) {
      // A previous endpoint start may have failed after the client came up;
      // retry it here instead of leaving `ovsa dsh model` permanently blind.
      if (!state.settingsApi || state.settingsApi.closed) await ensureSettingsEndpoint();
      return state.client;
    }
    state.start ??= (async () => {
      if (!state.client.running) await state.client.start();
      if (!state.migrated) {
        const migration = await migrateDshSettings({
          client: state.client, config: daemon.config,
          logger: daemon.logger.child({ component: 'dsh-settings' }),
        });
        daemon.logger.info('dsh_settings_migrate', {
          status: migration.status, wrote: migration.wrote, missing: migration.missing,
        });
        // Only a verified migration (or no migration to do) marks the client
        // ready for work; a failure keeps the pending record for the next
        // ensure, including one in this same process.
        state.migrated = true;
      }
      // `ovsa dsh model` reaches this daemon over a loopback endpoint, so the
      // CLI writes through the same DSH connection the sessions use (D7: only
      // an absent daemon falls back to a one-off DSH).
      // The endpoint lives as long as the daemon, not one DSH process: a
      // crashed DSH restarts on the same client, and a replaced client gets a
      // fresh endpoint. Closing it on connection loss would send the CLI to a
      // one-off DSH that writes a document this instance never reads.
      await ensureSettingsEndpoint();
      return state.client;
    })().finally(() => { state.start = null; });
    return state.start;
  }

  async function start() {
    state.client = daemon.createDshClient();
    // One session book for the router and every worker task: the router's
    // lease, each task's lease and the durable session ledger behind them
    // share one owner fence.
    state.sessions = new DshSessionBook({
      client: state.client,
      store: daemon.store,
      logger: daemon.logger.child({ component: 'dsh-sessions' }),
    });
    // The client answers the server's own requests with a refusal; only the
    // fact is recorded, never the request's contents.
    state.client.onServerRequest((frame) => {
      daemon.logger.info('dsh_server_request_declined', { method: frame.method });
    });
    // A process the daemon did not stop is restarted once (SPEC §5.3): the
    // engine and the workers rebuild their sessions on the new process. A
    // second loss stays down until the daemon restarts, rather than looping.
    state.client.onConnectionLost((error) => {
      if (daemon.shuttingDown) return;
      if (state.restarts >= 1) {
        daemon.logger.error('dsh_client_lost_not_restarted', { error: safeError(error) });
        return;
      }
      state.restarts += 1;
      daemon.logger.warn('dsh_client_lost_restarting_once', { error: safeError(error) });
      void ensureClient().catch((restartError) => {
        daemon.logger.error('dsh_client_restart_failed', { error: safeError(restartError) });
      });
    });
    if (daemon.bootRuntime() === 'dsh') {
      await ensureClient();
    }
  }

  async function close() {
    try { await state.settingsApi?.close(); } catch (error) { daemon.logger.warn('dsh_settings_api_close_failed', { error }); }
    try { await state.client?.stop({ graceMs: 5_000 }); } catch (error) {
      daemon.logger.warn('dsh_client_stop_failed', { error: safeError(error) });
    }
  }

  function agentRuntimeOptions() {
    // The runtime's DSH backend takes its sessions as leases on this client
    // (SPEC §5.3); the factory starts it first when it is still stopped.
    return {
      dshClient: state.client,
      dshClientReady: () => ensureClient(),
      dshSessions: state.sessions,
    };
  }

  function workerOptions() {
    return {
      dshClient: state.client,
      // A worker-only instance starts the shared client on its first DSH task
      // turn (the matrix router is on another runtime, so boot did not start
      // it); every worker shares that one client.
      ensureClient: () => ensureClient(),
      sessionBook: state.sessions,
    };
  }

  function taskOptions() {
    return { taskSessionPorts: { dsh: dshTaskSessionPort(state.sessions) } };
  }

  const define = (name, read, write) => Object.defineProperty(daemon, name, {
    configurable: true,
    enumerable: true,
    get: read,
    set: write,
  });
  define('dshClient', () => state.client, (value) => { state.client = value; });
  define('dshStart', () => state.start, (value) => { state.start = value; });
  define('dshMigrated', () => state.migrated, (value) => { state.migrated = value; });
  define('dshRestarts', () => state.restarts, (value) => { state.restarts = value; });
  define('dshSessions', () => state.sessions, (value) => { state.sessions = value; });
  define('dshSettingsApi', () => state.settingsApi, (value) => { state.settingsApi = value; });
  daemon.createDshClient = () => createClient();
  daemon.ensureDshClient = () => ensureClient();

  return { start, close, agentRuntimeOptions, workerOptions, taskOptions };
}

export const dshRuntimeAdapter = Object.freeze({
  id: 'dsh',
  driver: createDshDriver,
  factoryOptions: dshRuntimeFactoryOptions,
  attachHost: attachDshRuntime,
  taskSessionPort: (options) => (options?.sessionBook ? dshTaskSessionPort(options.sessionBook) : null),
  workerAdapter: dshWorkerAdapter,
});
