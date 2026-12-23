// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared runner helpers: process-tree sampling, spawn counting, trace files.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

export const PAGE_KB = 4;

export function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

export function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export async function waitFor(predicate, timeoutMs = 5_000, intervalMs = 5) {
  const deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return await predicate();
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// A logger that keeps warnings (e.g. v2's dsh_version_untested) and stays quiet
// enough not to perturb the measured runs.
export function makeLogger() {
  const warnings = [];
  const logger = {
    warnings,
    debug() {}, info() {}, warn(label, fields) { warnings.push({ label, ...fields }); }, error(label, fields) {
      warnings.push({ label, level: 'error', ...fields });
    },
    child() { return logger; },
  };
  return logger;
}

export function createRoot(prefix = 'ovsa-phase1-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  for (const dir of [dataDir, workspace, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root, dataDir, workspace, home };
}

export function cleanupRoot(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

// --- process tree sampling (runner-side snapshots) --------------------------

export function childPids(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    return text ? text.split(/\s+/).map(Number) : [];
  } catch { return []; }
}

export function readStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    return {
      pid,
      state: fields[0],
      ppid: Number(fields[1]),
      utime: Number(fields[11]),
      stime: Number(fields[12]),
      cutime: Number(fields[13]),
      cstime: Number(fields[14]),
    };
  } catch { return null; }
}

export function readRssKb(pid) {
  try {
    const fields = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
    return Number(fields[1]) * PAGE_KB;
  } catch { return 0; }
}

// Walk the process tree rooted at `rootPid` via /proc/<pid>/task/<pid>/children.
export function collectTree(rootPid) {
  const rows = [];
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const stat = readStat(pid);
    if (!stat) continue;
    rows.push({ ...stat, rssKb: readRssKb(pid) });
    for (const child of childPids(pid)) if (!seen.has(child)) stack.push(child);
  }
  return rows;
}

// CPU ticks of the live tree, counting every process once: utime+stime for the
// process itself and cutime+cstime for children it already reaped (those are
// no longer in the tree, so no double count).
export function treeCpuTicks(rootPid) {
  return collectTree(rootPid).reduce((sum, row) => sum + row.utime + row.stime + row.cutime + row.cstime, 0);
}

export function treeSnapshot(rootPid) {
  const rows = collectTree(rootPid);
  return {
    procs: rows.length,
    rssKb: rows.reduce((sum, row) => sum + row.rssKb, 0),
    ticks: rows.reduce((sum, row) => sum + row.utime + row.stime + row.cutime + row.cstime, 0),
  };
}

// --- spawn counting injection seams ---------------------------------------

export function makeSpawnCounter() {
  const counts = { probe: 0, channel: 0, host: 0, dsh: 0, other: 0 };
  const events = [];
  const children = new Set();
  let originMs = null;

  function note(role, command, args) {
    counts[role] += 1;
    events.push({
      role, atMs: originMs === null ? null : nowMs() - originMs,
      command: path.basename(String(command)), args: args.map(String).slice(0, 4),
    });
  }

  function wrap(realSpawn, classify) {
    return (command, args = [], options = {}) => {
      let role = 'other';
      try { role = classify(command, args) ?? 'other'; } catch { role = 'other'; }
      note(role, command, args);
      const child = realSpawn(command, args, options);
      if (child && typeof child.once === 'function') {
        children.add(child);
        child.once('exit', () => children.delete(child));
        child.once('error', () => children.delete(child));
      }
      return child;
    };
  }

  return {
    counts,
    events,
    children,
    setOrigin(ms) { originMs = ms; },
    wrap,
    refresh() { return events.map((event) => ({ ...event })); },
    reset() { for (const key of Object.keys(counts)) counts[key] = 0; events.length = 0; },
  };
}

export async function waitForChildExit(child, timeoutMs = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', () => finish(true));
    child.once('close', () => finish(true));
    child.once('error', () => finish(true));
  });
}

export async function waitForChildrenExit(children, timeoutMs = 3_000) {
  await Promise.all([...children].map(child => waitForChildExit(child, timeoutMs)));
}

// --- trace / stats files ---------------------------------------------------

export function parseTrace(file) {
  const spawns = [];
  const turns = [];
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { spawns, turns }; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.t === 'spawn') spawns.push(record);
    else if (record.t === 'turn') turns.push(record);
  }
  return { spawns, turns };
}

export function readStats(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// --- descriptive statistics (report/report also bootstraps) ----------------

export function sorted(values) {
  return [...values].sort((a, b) => a - b);
}

export function quantile(values, q) {
  const list = sorted(values);
  if (list.length === 0) return null;
  if (list.length === 1) return list[0];
  const pos = (list.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return list[lo];
  return list[lo] + (list[hi] - list[lo]) * (pos - lo);
}

export function median(values) {
  return quantile(values, 0.5);
}

export function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export async function stopChild(child, signal = 'SIGTERM', timeoutMs = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill(signal); } catch { /* already gone */ }
  if (!(await waitForChildExit(child, timeoutMs))) {
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
    await waitForChildExit(child, 1_000);
  }
}

export { once };
