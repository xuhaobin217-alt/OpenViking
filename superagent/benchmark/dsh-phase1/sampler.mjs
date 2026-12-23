#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// External process-tree sampler for one runner run: peak process count and
// peak summed RSS, plus a coarse CPU timeline via /proc/<pid>/stat. Runs as a
// separate process so the measured runner tree is not perturbed by sampling.

import fs from 'node:fs';
import { childPids, readStat, readRssKb, writeJson } from './arms/common.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    args[argv[i].slice(2)] = argv[i + 1];
    i += 1;
  }
  return args;
}
const args = parseArgs(process.argv.slice(2));
const rootPid = Number(args.pid);
const outFile = args.out;
const intervalMs = Number(args.interval ?? 15);

function cmdline(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return ''; }
}

function descendants(pid) {
  const list = [];
  const stack = [pid];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    list.push(current);
    for (const child of childPids(current)) if (!seen.has(child)) stack.push(child);
  }
  return list;
}

function findRunner() {
  for (const pid of descendants(rootPid)) {
    if (cmdline(pid).includes('arms/runner.mjs')) return pid;
  }
  return null;
}

const state = {
  rootPid, runnerPid: null, samples: 0,
  peakProcs: 0, peakRssKb: 0, peakCpuTicks: 0, firstAt: Date.now(), lastAt: Date.now(),
  maxRunnerProcs: 0,
};

function sample() {
  state.samples += 1;
  state.lastAt = Date.now();
  if (!state.runnerPid) state.runnerPid = findRunner();
  if (!state.runnerPid) return;
  const pids = descendants(state.runnerPid);
  let rss = 0;
  let ticks = 0;
  for (const pid of pids) {
    rss += readRssKb(pid);
    const stat = readStat(pid);
    if (stat) ticks += stat.utime + stat.stime + stat.cutime + stat.cstime;
  }
  state.peakProcs = Math.max(state.peakProcs, pids.length);
  state.peakRssKb = Math.max(state.peakRssKb, rss);
  state.peakCpuTicks = Math.max(state.peakCpuTicks, ticks);
}

const timer = setInterval(sample, intervalMs);
sample();

function finish() {
  clearInterval(timer);
  try { writeJson(outFile, state); } catch { /* best effort */ }
  process.exit(0);
}
process.once('SIGTERM', finish);
process.once('SIGINT', finish);
process.stdin.resume();
process.stdin.once('end', finish);
