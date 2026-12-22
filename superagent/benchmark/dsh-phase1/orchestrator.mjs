// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A/B interleaved orchestrator for the Phase 1 P0 benchmark: one fresh runner
// process per (scenario, arm, round[, block]), under `taskset` and
// `/usr/bin/time -v`, with an external /proc tree sampler.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  P0_SCENARIOS, V1_PIN, V1_WIRE_SAME_AS, V1_WIRE_PATHS, V2_PIN, PHASE1_VERSION,
} from './scenarios.mjs';
import { FIXTURE_SHA256, FIXTURE_EVENT_HASH } from './fixtures.mjs';
import { writeJson, readJson, waitForChildExit } from './arms/common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'arms', 'runner.mjs');
const SAMPLER = path.join(HERE, 'sampler.mjs');

export function repoRootFromWorktree() {
  // .../superagent/benchmark/dsh-phase1 -> worktree root
  return path.resolve(HERE, '..', '..', '..');
}

function git(args, cwd) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: out.trimEnd() };
  } catch (error) {
    return { ok: false, out: '', err: String(error?.stderr ?? error?.message ?? error).trimEnd() };
  }
}

export function collectMeta({ v1Tree, phase, rounds, turns, injections, seed, cpus, scenarios }) {
  const worktree = repoRootFromWorktree();
  // The main repository is the common git dir's parent; worktrees share it.
  const commonDir = git(['rev-parse', '--git-common-dir'], worktree);
  const repo = commonDir.ok ? path.resolve(worktree, commonDir.out) : worktree;
  const diffArgs = ['diff', '--stat', `${V1_WIRE_SAME_AS}..${V1_PIN}`, '--', ...V1_WIRE_PATHS];
  const diff = git(diffArgs, repo);
  const v1Commit = git(['rev-parse', '--verify', `${V1_PIN}^{commit}`], repo);
  const v2Head = git(['rev-parse', '--verify', 'HEAD'], worktree);
  const v2Branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree);
  const status = git(['status', '--porcelain'], worktree);
  const dirtyEntries = status.ok ? status.out.split('\n').filter(Boolean) : [];
  return {
    phase,
    version: PHASE1_VERSION,
    generatedAt: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cpuCount: os.cpus().length,
    loadavgBefore: os.loadavg(),
    rounds, turns, injections, seed, taskset: cpus,
    scenarios: scenarios.map(s => ({ id: s.id, title: s.title, arms: s.arms, rounds: s.rounds, turns: s.turns ?? null, warmup: s.warmup ?? null, injections: s.injections ?? null, aa: Boolean(s.aa) })),
    fixture: { path: 'fixtures/turn-events.json', sha256: FIXTURE_SHA256, eventHash: FIXTURE_EVENT_HASH, events: 27 },
    v1: {
      pin: V1_PIN,
      wireSameAs: V1_WIRE_SAME_AS,
      commit: v1Commit.ok ? v1Commit.out : null,
      tree: v1Tree,
      diffCommand: `git ${diffArgs.join(' ')}`,
      diffCommandCwd: repo,
      diffOutput: diff.out,
      diffEmpty: diff.ok && diff.out.trim() === '',
      treeReady: fs.existsSync(path.join(v1Tree, 'superagent', 'packages', 'daemon', 'src', 'dsh-host', 'manager.mjs')),
    },
    v2: {
      pin: V2_PIN,
      head: v2Head.ok ? v2Head.out : null,
      branch: v2Branch.ok ? v2Branch.out : null,
      dirty: dirtyEntries.length > 0,
      dirtyEntries,
      dirtyNote: dirtyEntries.every(entry => entry.includes('superagent/benchmark/dsh-phase1/'))
        ? 'only the untracked benchmark directory itself' : 'non-benchmark changes present',
    },
    clockBoundary: 'per-turn wall = submit/executor.start -> terminal callback; fake turn replay is synchronous (setImmediate), no sleep',
    fakeVersion: '0.3.0-rc.4',
    knownWarnings: { v1: 'none (0.3.0-rc.4 is in v1 DSH_TESTED)', v2: 'dsh_version_untested (tested: 0.3.0-rc.1, 0.3.0-rc.3)' },
    host: os.hostname(),
    argv: process.argv.slice(2),
  };
}

function parseTimeFile(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const pick = (label) => {
    const match = new RegExp(`${label}:\\s*([0-9.]+)`).exec(raw);
    return match ? Number(match[1]) : null;
  };
  const user = pick('User time \\(seconds\\)');
  const sys = pick('System time \\(seconds\\)');
  const rss = pick('Maximum resident set size \\(kbytes\\)');
  const exit = (() => {
    const match = /Exit status:\s*(\d+)/.exec(raw);
    return match ? Number(match[1]) : null;
  })();
  return {
    raw, userSec: user, sysSec: sys, cpuMs: user !== null && sys !== null ? (user + sys) * 1000 : null,
    maxRssKb: rss, exitStatus: exit,
  };
}

async function runOne({ scenario, armLabel, block, round, outRoot, v1Tree, cpus, rounds, turns, warmup, injections, timeoutMs = 300_000 }) {
  const parts = (() => {
    if (armLabel === 'v1') return { arm: 'v1', variant: 'stock' };
    if (armLabel === 'v1-nodelay') return { arm: 'v1', variant: 'nodelay' };
    return { arm: 'v2', variant: 'stock' };
  })();
  const suffix = block ? `.${block}` : '';
  const id = `${scenario.id}.${armLabel}${suffix}.r${round}`;
  const rawPath = path.join(outRoot, 'raw', `${id}.jsonl`);
  const summaryPath = path.join(outRoot, 'summaries', `${id}.json`);
  const timeFile = path.join(outRoot, 'runs', `${id}.time.txt`);
  const samplerFile = path.join(outRoot, 'runs', `${id}.sampler.json`);
  const logFile = path.join(outRoot, 'runs', `${id}.log`);
  for (const file of [rawPath, summaryPath, timeFile, samplerFile, logFile]) fs.rmSync(file, { force: true });

  const runnerArgs = [
    RUNNER,
    '--arm', parts.arm,
    '--scenario', scenario.runner,
    '--variant', parts.variant,
    '--turns', String(turns ?? scenario.turns ?? 0),
    '--warmup', String(warmup ?? scenario.warmup ?? 0),
    '--injections', String(injections ?? scenario.injections ?? 5),
    '--round', String(round),
    '--v1-tree', v1Tree,
    '--out', summaryPath,
    '--raw', rawPath,
  ];
  const command = ['/usr/bin/time', '-v', '-o', timeFile];
  if (cpus) command.push('taskset', '-c', cpus);
  command.push(process.execPath, ...runnerArgs);

  const logStream = fs.createWriteStream(logFile, { flags: 'w' });
  const child = spawn(command[0], command.slice(1), {
    cwd: HERE,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PHASE1_ORCHESTRATOR: '1' },
  });
  child.stdout.on('data', chunk => logStream.write(chunk));
  child.stderr.on('data', chunk => logStream.write(chunk));
  const sampler = spawn(process.execPath, [SAMPLER, '--pid', String(child.pid), '--out', samplerFile, '--interval', '15'], {
    cwd: HERE, stdio: ['pipe', 'pipe', 'pipe'],
  });
  sampler.stdout.resume();
  sampler.stderr.resume();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }, timeoutMs);

  const exit = await new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: null, signal: String(error?.message ?? error) }));
  });
  clearTimeout(timer);
  await new Promise(resolve => logStream.end(resolve));
  try { sampler.kill('SIGTERM'); } catch { /* gone */ }
  await waitForChildExit(sampler, 1_000);
  // Ensure no leftover runner descendants remain in this round.
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }

  const summary = readJson(summaryPath, null);
  const time = parseTimeFile(timeFile);
  const samplerData = readJson(samplerFile, null);
  const record = {
    id, scenario: scenario.id, title: scenario.title, role: scenario.role,
    arm: armLabel, armBase: parts.arm, variant: parts.variant, block: block ?? null, round,
    exit, timedOut, time, sampler: samplerData,
    rawPath, summaryPath, timeFile, logFile,
    summary,
  };
  writeJson(path.join(outRoot, 'runs', `${id}.json`), record);
  const ok = summary && !summary.error && exit.code === 0 && !timedOut;
  process.stdout.write(`  ${ok ? 'ok ' : 'ERR'} ${id} wall=${summary?.wallMs ? summary.wallMs.toFixed(0) : '?'}ms cpu=${time?.cpuMs?.toFixed(0) ?? '?'}ms\n`);
  return record;
}

export async function runPhase({
  phase = 'p0', scenarios, rounds, turns, injections, outRoot, v1Tree, cpus = '8-15', seed = 1, timeoutMs,
}) {
  const worktree = repoRootFromWorktree();
  const meta = collectMeta({ v1Tree, phase, rounds, turns, injections, seed, cpus, scenarios });
  if (meta.v1.diffEmpty !== true) {
    throw new Error(`v1 wire diff is not empty; refusing to run.\n${meta.v1.diffCommand}\n${meta.v1.diffOutput}`);
  }
  if (!meta.v1.treeReady) {
    throw new Error(`v1 tree is not prepared at ${v1Tree}; run bash prepare-v1-tree.sh first`);
  }
  for (const dir of ['raw', 'summaries', 'runs']) fs.mkdirSync(path.join(outRoot, dir), { recursive: true });
  writeJson(path.join(outRoot, 'meta.json'), meta);
  meta.loadavgRunStart = os.loadavg();
  const records = [];
  const startedAt = Date.now();
  for (const scenario of scenarios) {
    process.stdout.write(`\n== ${scenario.id} ${scenario.title} (arms: ${scenario.arms.join(', ')}) ==\n`);
    const scenarioTurns = turns ?? scenario.turns ?? 0;
    const scenarioRounds = rounds ?? scenario.rounds ?? 5;
    const scenarioInjections = injections ?? scenario.injections ?? 5;
    for (let round = 1; round <= scenarioRounds; round += 1) {
      const order = round % 2 === 1 ? [...scenario.arms] : [...scenario.arms].reverse();
      for (const armLabel of order) {
        const blocks = scenario.aa ? (round % 2 === 1 ? ['a', 'b'] : ['b', 'a']) : [null];
        for (const block of blocks) {
          const record = await runOne({
            scenario, armLabel, block, round, outRoot, v1Tree, cpus,
            turns: scenarioTurns, warmup: scenario.warmup ?? 0, injections: scenarioInjections, timeoutMs,
          });
          records.push(record);
        }
      }
    }
  }
  meta.loadavgRunEnd = os.loadavg();
  meta.endedAt = new Date().toISOString();
  meta.elapsedMs = Date.now() - startedAt;
  meta.recordCount = records.length;
  writeJson(path.join(outRoot, 'meta.json'), meta);
  writeJson(path.join(outRoot, 'records.json'), records);
  return { meta, records, outRoot };
}

export { P0_SCENARIOS };
