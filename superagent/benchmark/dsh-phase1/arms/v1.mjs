// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// v1 arm: upstream `origin/feat/vika @ 78d4fef319` (exported to /tmp by
// prepare-v1-tree.sh). Real `DshHost` manager + real `channel.mjs` child
// process + real driver/engine/WorkerExecutor/Store; only the DSH process
// internals are `fakes/fake-dsh-host-v1.mjs`.
//
// `v1+nodelay` is a diagnostic: `net.createServer` is wrapped before the
// manager is constructed so accepted sockets get `setNoDelay(true)`. The
// product tree is never modified.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EFFORT, MODEL, ROUTER_AUTHORITY, WORKER_POLICY_AUTHORITY, taskFor,
} from '../fixtures.mjs';
import {
  makeLogger, makeSpawnCounter, nowMs, waitFor, waitForChildExit, waitForChildrenExit, sleep,
} from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_HOST = path.resolve(HERE, '..', 'fakes', 'fake-dsh-host-v1.mjs');

function patchNetNoDelay() {
  const original = net.createServer;
  net.createServer = function patchedCreateServer(...args) {
    const index = args.findIndex(arg => typeof arg === 'function');
    if (index >= 0) {
      const listener = args[index];
      args[index] = (socket) => {
        try { socket.setNoDelay(true); } catch { /* diagnostic only */ }
        return listener(socket);
      };
    }
    return original.apply(this, args);
  };
  return () => { net.createServer = original; };
}

function classifyEngineSpawn(_command, args) {
  if (args.some(arg => String(arg) === '--version')) return 'probe';
  if (args.some(arg => String(arg).endsWith('channel.mjs'))) return 'channel';
  return 'other';
}

function classifyWorkerSpawn(_command, args) {
  if (args.some(arg => String(arg).endsWith('channel.mjs'))) return 'channel';
  return 'other';
}

export async function createArm({ root, v1Tree, variant, nodelay = false, logger = makeLogger() }) {
  const restoreNet = nodelay ? patchNetNoDelay() : null;
  const base = path.join(v1Tree, 'superagent', 'packages', 'daemon', 'src');
  const imp = (rel) => import(pathToFileURL(path.join(base, rel)).href);
  const [manager, factoryMod, storeMod, workerMod, platform] = await Promise.all([
    imp('dsh-host/manager.mjs'), imp('runtime-factory.mjs'), imp('store.mjs'),
    imp('worker-executor.mjs'), imp('platform/index.mjs'),
  ]);
  const config = {
    dataDir: root.dataDir,
    workspace: root.workspace,
    homeDir: root.home,
    scheduler: 'workers',
    connectors: [],
    profile: '',
    dshBin: FAKE_HOST,
    dshSkillRoots: [],
    dshHomeMode: 'isolated',
    actionSocketPath: platform.localSocketPath(root.dataDir),
    actionMcpPath: path.join(base, 'actions', 'mcp.mjs'),
    dshStartTimeoutMs: 30_000,
    dshWorkerConcurrency: 0,
    dshEffort: EFFORT,
  };

  const counter = makeSpawnCounter();
  const phases = {};
  let host = null;
  let store = null;
  let cognition = null;
  let runtime = null;
  let routerSettle = null;
  let routerSeq = 0;
  let executor = null;
  let task = null;
  let workerSeq = 0;
  let hostChild = null;

  async function ensureHost() {
    if (host) return host;
    host = manager.dshHost(config, { spawnHost: counter.wrap(platform.spawn, () => 'host') });
    await host.prepare();
    return host;
  }

  function ensureStore() {
    if (store) return store;
    store = new storeMod.Store(path.join(root.dataDir, 'state.sqlite3'), logger);
    cognition = store.initializeCognition('dsh', ROUTER_AUTHORITY);
    return store;
  }

  async function startRouter() {
    await ensureHost();
    ensureStore();
    const t0 = nowMs();
    const dshFactory = factoryMod.createRuntimeFactories(config, store, logger).dsh;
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
    phases.runtimeStartMs = nowMs() - t0;
    return { phases: { ...phases } };
  }

  async function startBackend({ minimal = false } = {}) {
    // The v1 shared backend (the DSH host process) is started by the first
    // channel bind; starting the router engine brings it up with one session.
    // `minimal` leaves the host to be started by the first worker channel.
    if (minimal) { await ensureHost(); return { phases: {} }; }
    return await startRouter();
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
      executor = new workerMod.WorkerExecutor({
        config, logger, spawn: counter.wrap(platform.spawn, classifyWorkerSpawn),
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
    const activeHost = host ?? manager.dshHost(config);
    const child = activeHost.child;
    if (!child || child.exitCode !== null) throw new Error('v1 DSH host is not running');
    const pid = child.pid;
    process.kill(pid, 'SIGKILL');
    if (role === 'router') {
      await waitFor(() => runtime && (runtime.phase === 'reconnecting' || runtime.phase === 'connecting'), 5_000, 5);
    } else {
      await waitFor(() => activeHost.child === null, 5_000, 5);
    }
    return { pid, observedMs: nowMs() - t0 };
  }

  async function waitRecoveryReady() {
    // v1's host is restarted by the manager on the next channel bind; nothing
    // to wait for before submitting the next turn.
    return true;
  }

  function resetRestartBudget() { /* v1 has no daemon-side restart budget */ }

  async function stop() {
    const dbg = (m) => { if (process.env.PHASE1_STOP_DEBUG === '1') process.stderr.write(`[stop] ${m} t=${nowMs().toFixed(0)}\n`); };
    try {
      if (executor) { executor = null; }
      if (runtime) {
        const active = runtime;
        runtime = null;
        dbg('runtime.stop begin');
        try { await active.stop(); } catch { /* best effort */ }
        dbg('runtime.stop end');
      }
      const activeHost = host ?? manager.dshHost(config);
      if (activeHost?.child) {
        const child = activeHost.child;
        dbg(`kill host ${child.pid}`);
        try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
        const ok = await waitForChildExit(child, 1_500);
        dbg(`host exited=${ok}`);
      }
      dbg('closeDshHost begin');
      try { await manager.closeDshHost(config); } catch { /* best effort */ }
      dbg('closeDshHost end');
      host = null;
      dbg('wait children begin');
      await waitForChildrenExit(counter.children, 2_000);
      dbg('wait children end');
      try { store?.close(); } catch { /* best effort */ }
      store = null;
      cognition = null;
      dbg('stop done');
    } finally {
      if (restoreNet) restoreNet();
    }
  }

  return {
    arm: 'v1',
    variant,
    config,
    counter,
    phases,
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
