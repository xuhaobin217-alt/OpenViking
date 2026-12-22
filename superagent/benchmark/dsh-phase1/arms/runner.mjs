#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One scenario x arm x round, in a fresh runner process. The orchestrator
// spawns this under `taskset` and `/usr/bin/time -v`; the runner converts the
// raw timings/counters into a summary JSON plus a per-turn JSONL file.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRoot, cleanupRoot, makeLogger, nowMs, readJson, readStats, parseTrace,
  treeSnapshot, treeCpuTicks, writeJson, waitForChildrenExit, sleep as sleepUnref,
} from './common.mjs';
import { promptFor, TASK_ID } from '../fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { args[name] = true; } else { args[name] = next; i += 1; }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const armName = args.arm;
const scenario = args.scenario;
const variant = args.variant || 'stock';
const turns = Number(args.turns ?? 30);
const warmup = Number(args.warmup ?? 2);
const v1Tree = args['v1-tree'] || '/tmp/ovsa-phase1-v1';
const outFile = args.out;
const rawFile = args.raw;
const round = Number(args.round ?? 0);
const injections = Number(args.injections ?? 5);

if (!armName || !scenario || !outFile || !rawFile) {
  process.stderr.write('usage: runner.mjs --arm v1|v2 --scenario S1|S3|S4|S5|S7-router|S7-worker|S10-router|S10-worker --variant stock|nodelay --turns N --out summary.json --raw turns.jsonl --v1-tree DIR\n');
  process.exit(2);
}

const t0 = nowMs();
const rootBundle = createRoot(`ovsa-phase1-${armName}-${scenario}-`);
const { root } = rootBundle;
const traceFile = path.join(root, 'trace.jsonl');
const statsFile = path.join(root, 'fake-stats.json');
const sessionFile = path.join(root, 'sessions.json');
const useSessionFile = scenario.startsWith('S7');
process.env.PHASE1_FIXTURE = path.resolve(HERE, '..', 'fixtures', 'turn-events.json');
process.env.PHASE1_TRACE = traceFile;
process.env.PHASE1_STATS = statsFile;
process.env.PHASE1_CLOSE_MODE = 'resume';
if (useSessionFile) process.env.PHASE1_SESSION_FILE = sessionFile;
else delete process.env.PHASE1_SESSION_FILE;

const logger = makeLogger();
const rawStream = fs.createWriteStream(rawFile, { flags: 'w' });
function raw(record) { rawStream.write(`${JSON.stringify(record)}\n`); }

function snapshotSpawns(counter) {
  return { ...counter.counts };
}
function spawnDelta(before, after) {
  const delta = {};
  for (const key of Object.keys(after)) delta[key] = after[key] - (before[key] ?? 0);
  return delta;
}

async function withTimeout(promise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function timed(fn) {
  const cpu0 = process.cpuUsage();
  const start = nowMs();
  const result = await fn();
  const wallMs = nowMs() - start;
  const cpu = process.cpuUsage(cpu0);
  return { wallMs, cpuUs: cpu.user + cpu.system, result };
}

const summary = {
  scenario, arm: armName, variant, round, turns, warmup, root, startedAt: new Date().toISOString(),
};

let arm = null;
let exitCode = 0;
try {
  const armModule = await import(armName === 'v1' ? './v1.mjs' : './v2.mjs');
  arm = await armModule.createArm({
    root: rootBundle,
    v1Tree,
    variant,
    nodelay: variant === 'nodelay',
    logger,
  });
  arm.counter.setOrigin(t0);

  const snapTurn = (index, phase, outcome, extra = {}) => ({
    index, phase,
    wallMs: outcome.wallMs, cpuUs: outcome.cpuUs,
    ok: outcome.result?.ok !== false,
    error: outcome.result?.error ?? null,
    ...extra,
  });

  if (scenario === 'S1') {
    const before = snapshotSpawns(arm.counter);
    const ready = await timed(() => arm.startRouter());
    const readyAt = nowMs();
    const readySnap = treeSnapshot(process.pid);
    const ticksReady = treeCpuTicks(process.pid);
    const first = await timed(() => arm.routerTurn(promptFor(1)));
    const firstAt = nowMs();
    const ticksFirst = treeCpuTicks(process.pid);
    summary.readyMs = readyAt - t0;
    summary.startCallMs = ready.wallMs;
    summary.firstTurnMs = first.wallMs;
    summary.firstTurnAtMs = firstAt - t0;
    summary.cpu = { readyTicks: ticksReady, firstTurnTicks: ticksFirst - ticksReady, totalTicks: ticksFirst };
    summary.idle = readySnap;
    summary.phases = { ...arm.phases };
    summary.spawns = snapshotSpawns(arm.counter);
    summary.spawnEvents = arm.counter.refresh();
    summary.turns = [snapTurn(0, 'cold', first, { spawns: spawnDelta(before, snapshotSpawns(arm.counter)) })];
    raw({ kind: 'turn', ...summary.turns[0], phase: 'first-turn' });
    summary.parity = parityFromTurn(first.result);
  } else if (scenario === 'S3' || scenario === 'S10-router') {
    const ready = await timed(() => arm.startRouter());
    summary.readyMs = nowMs() - t0;
    summary.phases = { ...arm.phases };
    for (let i = 0; i < warmup; i += 1) {
      const out = await timed(() => arm.routerTurn(promptFor(i + 1)));
      raw({ kind: 'warmup', index: i, wallMs: out.wallMs, cpuUs: out.cpuUs, ok: out.result.ok, error: out.result.error ?? null });
    }
    const idleSnap = treeSnapshot(process.pid);
    const ticksStart = treeCpuTicks(process.pid);
    const cpu0 = process.cpuUsage();
    const measuredStart = nowMs();
    const records = [];
    for (let i = 0; i < turns; i += 1) {
      const before = snapshotSpawns(arm.counter);
      const out = await timed(() => arm.routerTurn(promptFor(warmup + i + 1)));
      const after = snapshotSpawns(arm.counter);
      const record = snapTurn(i, 'measured', out, { spawns: spawnDelta(before, after) });
      records.push(record);
      raw({ kind: 'turn', ...record });
    }
    const measuredMs = nowMs() - measuredStart;
    const ticksEnd = treeCpuTicks(process.pid);
    const cpuEnd = process.cpuUsage(cpu0);
    summary.idle = idleSnap;
    summary.cpu = { measuredTicks: ticksEnd - ticksStart, selfMeasuredUs: cpuEnd.user + cpuEnd.system };
    summary.measuredWallMs = measuredMs;
    summary.spawns = snapshotSpawns(arm.counter);
    summary.spawnEvents = arm.counter.refresh();
    summary.turns = records;
  } else if (scenario === 'S4' || scenario === 'S5' || scenario === 'S10-worker') {
    const backend = await timed(() => arm.startBackend());
    summary.backendReadyMs = nowMs() - t0;
    summary.backendStartCallMs = backend.wallMs;
    summary.phases = { ...arm.phases };
    if (scenario === 'S4') {
      const snap = treeSnapshot(process.pid);
      const ticksStart = treeCpuTicks(process.pid);
      const before = snapshotSpawns(arm.counter);
      const out = await timed(() => arm.workerTurn(promptFor(1)));
      const ticksEnd = treeCpuTicks(process.pid);
      const record = snapTurn(0, 'first-turn', out, { spawns: spawnDelta(before, snapshotSpawns(arm.counter)) });
      summary.idle = snap;
      summary.firstTurnMs = out.wallMs;
      summary.firstTurnAtMs = nowMs() - t0;
      summary.cpu = { measuredTicks: ticksEnd - ticksStart };
      summary.spawns = snapshotSpawns(arm.counter);
      summary.spawnEvents = arm.counter.refresh();
      summary.turns = [record];
      raw({ kind: 'turn', ...record });
      summary.parity = parityFromTurn(out.result);
    } else {
      // S4's first turn, then 2 warmups, then N measured turns on the same task.
      const first = await timed(() => arm.workerTurn(promptFor(1)));
      raw({ kind: 'warmup', index: 0, phase: 'first', wallMs: first.wallMs, cpuUs: first.cpuUs, ok: first.result.ok, error: first.result.error ?? null });
      for (let i = 0; i < warmup; i += 1) {
        const out = await timed(() => arm.workerTurn(promptFor(i + 2)));
        raw({ kind: 'warmup', index: i + 1, wallMs: out.wallMs, cpuUs: out.cpuUs, ok: out.result.ok, error: out.result.error ?? null });
      }
      const idleSnap = treeSnapshot(process.pid);
      const ticksStart = treeCpuTicks(process.pid);
      const cpu0 = process.cpuUsage();
      const measuredStart = nowMs();
      const records = [];
      for (let i = 0; i < turns; i += 1) {
        const before = snapshotSpawns(arm.counter);
        const out = await timed(() => arm.workerTurn(promptFor(warmup + i + 2)));
        const after = snapshotSpawns(arm.counter);
        const record = snapTurn(i, 'measured', out, { spawns: spawnDelta(before, after) });
        records.push(record);
        raw({ kind: 'turn', ...record });
      }
      const measuredMs = nowMs() - measuredStart;
      const ticksEnd = treeCpuTicks(process.pid);
      const cpuEnd = process.cpuUsage(cpu0);
      summary.idle = idleSnap;
      summary.cpu = { measuredTicks: ticksEnd - ticksStart, selfMeasuredUs: cpuEnd.user + cpuEnd.system };
      summary.measuredWallMs = measuredMs;
      summary.spawns = snapshotSpawns(arm.counter);
      summary.spawnEvents = arm.counter.refresh();
      summary.turns = records;
    }
  } else if (scenario === 'S7-router' || scenario === 'S7-worker') {
    const role = scenario === 'S7-router' ? 'router' : 'worker';
    if (role === 'router') {
      await timed(() => arm.startRouter());
      const warm = await timed(() => arm.routerTurn(promptFor(1)));
      raw({ kind: 'warmup', index: 0, phase: 'warm', wallMs: warm.wallMs, ok: warm.result.ok, error: warm.result.error ?? null });
    } else {
      await timed(() => arm.startBackend({ minimal: true }));
      const warm = await timed(() => arm.workerTurn(promptFor(1)));
      raw({ kind: 'warmup', index: 0, phase: 'warm', wallMs: warm.wallMs, ok: warm.result.ok, error: warm.result.error ?? null });
    }
    summary.readyMs = nowMs() - t0;
    const idleSnap = treeSnapshot(process.pid);
    const ticksStart = treeCpuTicks(process.pid);
    const recoveries = [];
    for (let i = 0; i < injections; i += 1) {
      arm.resetRestartBudget();
      const injectAt = nowMs();
      const kill = await arm.killBackend(role);
      const afterKillAt = nowMs();
      const ready = await arm.waitRecoveryReady(role);
      const afterReadyAt = nowMs();
      let attempts = 0;
      let success = false;
      let lastOutcome = null;
      let lastError = null;
      while (attempts < 3 && !success) {
        attempts += 1;
        const fn = role === 'router' ? () => arm.routerTurn(promptFor(i + 2)) : () => arm.workerTurn(promptFor(i + 2));
        const out = await timed(fn);
        lastOutcome = out;
        success = out.result.ok === true;
        lastError = out.result.error ?? null;
        if (!success) await new Promise(resolve => setTimeout(resolve, 150));
      }
      const endAt = nowMs();
      const record = {
        index: i, enabled: true, success, attempts,
        injectAtMs: injectAt - t0,
        killObservedMs: (afterKillAt - injectAt),
        readyWaitMs: (afterReadyAt - afterKillAt),
        backoffObservedMs: kill.observedMs,
        turnMs: lastOutcome?.wallMs ?? null,
        recoveryMs: endAt - injectAt,
        error: lastError,
      };
      recoveries.push(record);
      raw({ kind: 'recovery', ...record });
    }
    const ticksEnd = treeCpuTicks(process.pid);
    summary.idle = idleSnap;
    summary.cpu = { measuredTicks: ticksEnd - ticksStart };
    summary.recoveries = recoveries;
    summary.recoveryMs = recoveries.map(r => r.recoveryMs);
    summary.recoverySuccess = recoveries.filter(r => r.success).length;
    summary.injections = injections;
    summary.spawns = snapshotSpawns(arm.counter);
    summary.spawnEvents = arm.counter.refresh();
    summary.turns = [];
  } else {
    throw new Error(`unknown scenario: ${scenario}`);
  }

  await withTimeout(arm.stop(), 6_000);
  await withTimeout(waitForChildrenExit(arm.counter.children, 1_500), 2_000);
  await new Promise(resolve => rawStream.end(resolve));

  const trace = parseTrace(traceFile);
  const stats = readStats(statsFile);
  summary.traceSpawns = trace.spawns;
  summary.fakeStats = stats;
  summary.seamSpawns = summary.spawns;
  summary.warnings = logger.warnings;
  // Align trace turn records with measured turns: the trace has all turns in
  // completion order; the measured ones are the last `turns` for warm
  // scenarios, or all warm/recovery turns for the others.
  if (scenario === 'S3' || scenario === 'S5' || scenario === 'S10-router' || scenario === 'S10-worker') {
    summary.traceTurns = trace.turns.slice(-turns);
  } else if (scenario === 'S7-router' || scenario === 'S7-worker') {
    const successful = summary.recoveries.filter(r => r.success).length;
    summary.traceTurns = trace.turns.slice(1, 1 + successful);
  } else {
    summary.traceTurns = trace.turns.slice(-1);
  }
  summary.traceTurnCount = trace.turns.length;
  summary.selfCpuTotal = process.cpuUsage();
  summary.endedAt = new Date().toISOString();
  summary.wallMs = nowMs() - t0;
  writeJson(outFile, summary);
} catch (error) {
  exitCode = 1;
  summary.error = error?.stack ?? String(error);
  try { writeJson(outFile, summary); } catch { /* ignore */ }
  process.stderr.write(`runner failed: ${summary.error}\n`);
  try { await withTimeout(Promise.resolve(arm?.stop?.()), 2_500); } catch { /* best effort */ }
  try {
    for (const child of arm?.counter?.children ?? []) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
    await withTimeout(waitForChildrenExit(arm?.counter?.children ?? [], 800), 1_200);
  } catch { /* ignore */ }
  try { await withTimeout(new Promise(resolve => rawStream.end(resolve)), 500); } catch { /* ignore */ }
  try { writeJson(outFile, summary); } catch { /* ignore */ }
} finally {
  if (args['keep-root'] !== true) cleanupRoot(root);
}

function parityFromTurn(result) {
  return {
    ok: result?.ok !== false,
    text: result?.text ?? null,
    usage: result?.usage ?? null,
    nativeSession: result?.nativeSession ?? null,
    error: result?.error ?? null,
  };
}

process.exit(exitCode);
