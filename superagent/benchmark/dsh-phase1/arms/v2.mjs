// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// v2 arm: this worktree's `feat/ovsa-dsh-v2 @ 890df184e`. Real
// `DshSessionClient` + `SessionLease` + `DshSessionBook` + `DshLeaseTransport`
// + driver/engine + `WorkerExecutor`/`DshWorkerPool` + real `Store`; only the
// DSH process internals are `fakes/fake-dsh-v2.mjs`.
//
// The runner mirrors the daemon wiring: one shared client, `ensureDshClient`
// (start + settings migration), `onConnectionLost` restarting the client once,
// `createRuntimeFactories(..., { dshClient, dshClientReady, dshSessions })`,
// and `WorkerExecutor({ dshClient, sessionBook })`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EFFORT, MODEL, ROUTER_AUTHORITY, WORKER_POLICY_AUTHORITY, taskFor,
} from '../fixtures.mjs';
import {
  makeLogger, makeSpawnCounter, nowMs, waitFor, waitForChildrenExit, sleep,
} from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', '..', '..', 'packages', 'daemon', 'src');
const FAKE_V2 = path.resolve(HERE, '..', 'fakes', 'fake-dsh-v2.mjs');
const imp = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);

function classifyEngineSpawn(_command, args) {
  if (args.some(arg => String(arg) === '--version')) return 'probe';
  return 'other';
}

export async function createArm({ root, variant, logger = makeLogger() }) {
  const [clientMod, bookMod, factoryMod, storeMod, workerMod, runtimeMod, profileMod, platform] = await Promise.all([
    imp('dsh-client.mjs'), imp('dsh-session-book.mjs'), imp('runtime-factory.mjs'), imp('store.mjs'),
    imp('worker-executor.mjs'), imp('dsh-runtime.mjs'), imp('dsh-profile.mjs'), imp('platform/index.mjs'),
  ]);
  let migrateDshSettings = null;
  try { migrateDshSettings = (await imp('dsh-settings-migrate.mjs')).migrateDshSettings; } catch { /* optional in the mirror */ }

  const overlay = profileMod.writeDshOverlay({ dataDir: root.dataDir });
  const env = runtimeMod.sanitizeDshEnv(process.env, { dataDir: root.dataDir, homeDir: root.home });
  for (const key of ['PHASE1_FIXTURE', 'PHASE1_TRACE', 'PHASE1_STATS', 'PHASE1_SESSION_FILE', 'PHASE1_CLOSE_MODE', 'PHASE1_TURN_DELAY_MS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const config = {
    dataDir: root.dataDir,
    workspace: root.workspace,
    homeDir: root.home,
    scheduler: 'workers',
    connectors: [],
    profile: '',
    dshBin: FAKE_V2,
    dshSkillRoots: [],
    dshHomeMode: 'isolated',
    actionSocketPath: platform.localSocketPath(root.dataDir),
    actionMcpPath: path.join(SRC, 'actions', 'mcp.mjs'),
    dshStartTimeoutMs: 30_000,
    dshWorkerConcurrency: 0,
    dshEffort: EFFORT,
    initialModel: MODEL,
  };

  const counter = makeSpawnCounter();
  const phases = {};
  const client = new clientMod.DshSessionClient({
    launch: {
      bin: FAKE_V2,
      args: runtimeMod.dshLaunchArgs({ patchPath: overlay }),
      cwd: root.workspace,
      env,
    },
    handshake: { cwd: root.workspace, provider: 'deepseek-official', model: 'deepseek-flash' },
    logger,
    timeouts: { startTimeoutMs: 30_000, controlTimeoutMs: 10_000, releaseTimeoutMs: 10_000, recycleGraceMs: 2_000 },
    spawnChild: counter.wrap(platform.spawn, () => 'dsh'),
  });

  let store = null;
  let cognition = null;
  let book = null;
  let runtime = null;
  let routerSettle = null;
  let routerSeq = 0;
  let executor = null;
  let task = null;
  let workerSeq = 0;
  let shuttingDown = false;
  let dshRestarts = 0;
  let dshStart = null;
  let lossCount = 0;

  async function ensureDshClient() {
    if (client.running) return client;
    if (!dshStart) {
      dshStart = (async () => {
        await client.start();
        if (migrateDshSettings) {
          try { await migrateDshSettings({ client, config, logger }); } catch (error) {
            logger.warn('dsh_settings_migrate_failed', { error: error?.message ?? String(error) });
          }
        }
        return client;
      })().finally(() => { dshStart = null; });
    }
    return await dshStart;
  }

  // Mirror daemon.mjs: one automatic client restart on an unrequested loss.
  client.onConnectionLost((error) => {
    lossCount += 1;
    if (shuttingDown) return;
    if (dshRestarts >= 1) {
      logger.warn('dsh_client_lost_not_restarted', { error: error?.message ?? String(error) });
      return;
    }
    dshRestarts += 1;
    logger.warn('dsh_client_lost_restarting_once', { error: error?.message ?? String(error) });
    void ensureDshClient().catch((restartError) => {
      logger.warn('dsh_client_restart_failed', { error: restartError?.message ?? String(restartError) });
    });
  });

  function ensureStore() {
    if (store) return store;
    store = new storeMod.Store(path.join(root.dataDir, 'state.sqlite3'), logger);
    cognition = store.initializeCognition('dsh', ROUTER_AUTHORITY);
    return store;
  }

  function ensureBook() {
    ensureStore();
    if (!book) book = new bookMod.DshSessionBook({ client, store, logger });
    return book;
  }

  async function startRouter() {
    ensureStore();
    ensureBook();
    const t0 = nowMs();
    await ensureDshClient();
    const clientStartMs = nowMs() - t0;
    const t1 = nowMs();
    const dshFactory = factoryMod.createRuntimeFactories(config, store, logger, {
      dshClient: client,
      dshClientReady: () => ensureDshClient(),
      dshSessions: book,
    }).dsh;
    runtime = dshFactory({
      cognitionEpoch: cognition.epoch,
      authorityToken: cognition.authorityToken,
      model: MODEL,
      effort: EFFORT,
      onTurnSucceeded: (info) => { const settle = routerSettle; routerSettle = null; settle?.({ ok: true, info }); },
      onTurnFailed: (info) => {
        const settle = routerSettle; routerSettle = null;
        settle?.({ ok: false, error: info?.error?.message ?? String(info?.error ?? 'turn failed'), info });
      },
      onTurnAbandoned: () => {},
      onAvailable: () => {},
      spawn: counter.wrap(platform.spawn, classifyEngineSpawn),
    });
    await runtime.start();
    const runtimeStartMs = nowMs() - t1;
    phases.clientStartMs = clientStartMs;
    phases.runtimeStartMs = runtimeStartMs;
    return { phases: { clientStartMs, runtimeStartMs } };
  }

  async function startBackend({ minimal = false } = {}) {
    ensureStore();
    if (!minimal) return await startRouter();
    // Minimal shared backend for the worker-loss recovery scenario: the one
    // DSH process is up; no router lease is opened.
    const t0 = nowMs();
    await ensureDshClient();
    phases.clientStartMs = nowMs() - t0;
    return { phases: { clientStartMs: phases.clientStartMs } };
  }

  async function routerTurn(text) {
    const outcome = await new Promise((resolve) => {
      routerSettle = resolve;
      runtime.submit([{ text, receiptId: `r-${++routerSeq}` }]);
    });
    return outcome;
  }

  async function workerTurn(prompt) {
    if (!executor) {
      ensureBook();
      executor = new workerMod.WorkerExecutor({
        config, logger, dshClient: client, sessionBook: book,
        settings: () => ({ runtime: 'dsh', model: MODEL, effort: EFFORT }),
      });
      task = taskFor(root);
    }
    const handle = executor.start({ task, prompt, authority: `${WORKER_POLICY_AUTHORITY}-${++workerSeq}` });
    const result = await handle.done;
    if (result?.nativeSession) task.native_session = result.nativeSession;
    return {
      ok: !result?.error,
      error: result?.error ?? null,
      text: result?.text ?? '',
      usage: result?.usage ?? null,
      nativeSession: result?.nativeSession ?? null,
    };
  }

  async function killBackend(role) {
    const t0 = nowMs();
    const pid = client.pid;
    if (!pid) throw new Error('v2 DSH process is not running');
    const before = lossCount;
    process.kill(pid, 'SIGKILL');
    if (role === 'router') {
      await waitFor(() => runtime && (runtime.phase === 'reconnecting' || runtime.phase === 'connecting'), 5_000, 5);
    } else {
      await waitFor(() => lossCount > before, 5_000, 5);
    }
    return { pid, observedMs: nowMs() - t0 };
  }

  async function waitRecoveryReady(role) {
    // For a worker turn the pool returns `connectionLost` while the client is
    // down; the daemon restarts it once. Wait for that restart before the next
    // worker turn. The router engine's reconnect waits on `ensureDshClient`
    // itself, so nothing extra is needed there.
    if (role !== 'worker') return true;
    return await waitFor(() => client.running, 8_000, 5);
  }

  function resetRestartBudget() {
    dshRestarts = 0;
  }

  async function stop() {
    shuttingDown = true;
    try {
      if (executor) {
        const active = executor;
        executor = null;
        try { await active.close(); } catch { /* best effort */ }
      }
      if (runtime) {
        const active = runtime;
        runtime = null;
        try { await active.stop(); } catch { /* best effort */ }
      }
      try { await client.stop(); } catch { /* best effort */ }
      await waitForChildrenExit(counter.children, 2_000);
      try { store?.close(); } catch { /* best effort */ }
      store = null;
      cognition = null;
      book = null;
    } finally {
      /* nothing else */
    }
  }

  return {
    arm: 'v2',
    variant,
    config,
    counter,
    phases,
    client,
    startRouter,
    startBackend,
    routerTurn,
    workerTurn,
    killBackend,
    waitRecoveryReady,
    resetRestartBudget,
    stop,
  };
}

export const V2_SOURCE = { file: FAKE_V2, root: path.resolve(SRC, '..', '..', '..') };
