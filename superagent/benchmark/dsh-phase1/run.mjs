#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Phase 1 benchmark entry point.
//
//   node run.mjs --phase p0 --rounds 5 --turns 30 --v1-tree /tmp/ovsa-phase1-v1 --out /tmp/phase1-p0
//   node run.mjs --phase p1 --p0-report /tmp/phase1-p0/report.md ...
//
// P0 runs the pre-registered scenarios S1/S3/S4/S5/S7/S10 (+ S3/S5 v1+nodelay)
// with R=5 fixed rounds. `--phase p1` refuses to run without an existing P0
// report; P1 scenarios are not implemented in this P0 delivery.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { P0_SCENARIOS, P1_SCENARIOS, ROUNDS, TURNS, INJECTIONS, PHASE1_VERSION } from './scenarios.mjs';
import { runPhase } from './orchestrator.mjs';
import { generateReport } from './report.mjs';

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
const phase = String(args.phase ?? 'p0');

if (!['p0', 'p1'].includes(phase)) {
  process.stderr.write(`run.mjs: --phase must be p0 or p1 (got ${phase})\n`);
  process.exit(2);
}

if (phase === 'p1') {
  const report = args['p0-report'];
  if (!report || typeof report !== 'string' || !fs.existsSync(report) || fs.statSync(report).size === 0) {
    process.stderr.write('run.mjs: --phase p1 requires --p0-report <existing non-empty P0 report>; refusing to run P1.\n');
    process.exit(2);
  }
  const text = fs.readFileSync(report, 'utf8');
  if (!/P0 gate/i.test(text)) {
    process.stderr.write('run.mjs: --p0-report does not contain a P0 gate section; refusing to run P1.\n');
    process.exit(2);
  }
  process.stderr.write(`run.mjs: P0 report found at ${report}. P1 scenarios are declared (${P1_SCENARIOS.map(s => s.id).join(', ')}) but NOT implemented/run in this P0 delivery; nothing executed.\n`);
  process.exit(3);
}

const quick = args.quick === true || args.smoke === true;
const smoke = args.smoke === true;
let scenarios = [...P0_SCENARIOS];
if (smoke) scenarios = scenarios.filter(s => ['S1', 'S4'].includes(s.id));
if (typeof args.scenario === 'string') {
  const wanted = new Set(args.scenario.split(',').map(s => s.trim()).filter(Boolean));
  scenarios = scenarios.filter(s => wanted.has(s.id));
  if (scenarios.length === 0) {
    process.stderr.write(`run.mjs: no P0 scenario matches --scenario ${args.scenario} (known: ${P0_SCENARIOS.map(s => s.id).join(', ')})\n`);
    process.exit(2);
  }
}

const rounds = quick ? Number(args.rounds ?? 1) : Number(args.rounds ?? ROUNDS);
const turns = quick ? Number(args.turns ?? 3) : Number(args.turns ?? TURNS);
const injections = quick ? Number(args.injections ?? 2) : Number(args.injections ?? INJECTIONS);
const v1Tree = String(args['v1-tree'] ?? '/tmp/ovsa-phase1-v1');
const outRoot = path.resolve(String(args.out ?? '/tmp/phase1-p0'));
const cpus = args.taskset === undefined ? '8-15' : String(args.taskset);
const seed = Number(args.seed ?? 1);

process.stdout.write(`run.mjs: phase=p0 version=${PHASE1_VERSION} rounds=${rounds} turns=${turns} injections=${injections} taskset=${cpus || '(none)'} v1-tree=${v1Tree} out=${outRoot}\n`);
fs.mkdirSync(outRoot, { recursive: true });

const { meta, records } = await runPhase({
  phase: 'p0', scenarios, rounds, turns, injections, outRoot, v1Tree, cpus, seed,
});
const failed = records.filter(r => r.summary?.error || r.exit?.code !== 0 || r.timedOut);
process.stdout.write(`\nrun.mjs: ${records.length} runs, ${failed.length} failed/errored; meta=${path.join(outRoot, 'meta.json')}\n`);
if (args['no-report'] !== true) {
  const reportPath = path.join(outRoot, 'report.md');
  const markdown = generateReport({ inDir: outRoot, outFile: reportPath });
  process.stdout.write(`run.mjs: report written to ${path.join(outRoot, 'report.md')} (${markdown.split('\n').length} lines)\n`);
}
process.exit(failed.length > 0 && args['allow-failures'] !== true ? 1 : 0);
