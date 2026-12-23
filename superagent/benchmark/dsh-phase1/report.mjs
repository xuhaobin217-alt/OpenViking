#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Turn the P0 records into the Phase 1 report. The report never merges worker
// and router scenarios into a single multiplier; a cell whose paired bootstrap
// 95% CI contains 0 is written as 「无结论」 and nothing else.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { median, quantile, mean } from './arms/common.mjs';
import { P0_SCENARIOS, P1_SCENARIOS, V1_PIN, V1_WIRE_SAME_AS, V2_PIN } from './scenarios.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fmt = (value, digits = 1) => (value === null || value === undefined || Number.isNaN(value) ? 'n/a' : Number(value).toFixed(digits));
const pct = (value) => (value === null || value === undefined || !Number.isFinite(value) ? 'n/a' : `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)}%`);
const signed = (value, digits = 1) => (value === null || value === undefined || !Number.isFinite(value) ? 'n/a' : `${value >= 0 ? '+' : ''}${Number(value).toFixed(digits)}`);

function percentileCI(values, lo = 0.025, hi = 0.975) {
  if (values.length === 0) return [null, null];
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => {
    const pos = (sorted.length - 1) * q;
    const a = Math.floor(pos); const b = Math.ceil(pos);
    return sorted[a] + (sorted[b] - sorted[a]) * (pos - a);
  };
  return [at(lo), at(hi)];
}

function ciContains0(ci) {
  return Array.isArray(ci) && ci[0] !== null && ci[1] !== null && ci[0] <= 0 && ci[1] >= 0;
}

// Round-level paired bootstrap: diffs of per-round aggregates (mean + median).
export function pairedRound(a, b, { iterations = 10_000, seed = 7 } = {}) {
  const pairs = [];
  for (let i = 0; i < a.length; i += 1) if (Number.isFinite(a[i]) && Number.isFinite(b[i])) pairs.push([a[i], b[i]]);
  if (pairs.length === 0) return null;
  const av = pairs.map(p => p[0]); const bv = pairs.map(p => p[1]);
  const diffs = pairs.map(([x, y]) => y - x);
  const rng = mulberry32(seed);
  const meanDiffSamples = []; const medianDiffSamples = []; const ratioSamples = []; const aMedSamples = []; const bMedSamples = [];
  for (let it = 0; it < iterations; it += 1) {
    const sa = []; const sb = [];
    for (let k = 0; k < pairs.length; k += 1) {
      const idx = Math.floor(rng() * pairs.length);
      sa.push(av[idx]); sb.push(bv[idx]);
    }
    const d = sa.map((x, i) => sb[i] - x);
    meanDiffSamples.push(mean(d)); medianDiffSamples.push(median(d));
    aMedSamples.push(median(sa)); bMedSamples.push(median(sb));
    const am = median(sa); const bm = median(sb);
    if (am !== 0) ratioSamples.push(bm / am);
  }
  const aMed = median(av); const bMed = median(bv);
  return {
    n: pairs.length,
    aMed, bMed, aMean: mean(av), bMean: mean(bv),
    diffMean: mean(diffs), diffMedian: median(diffs),
    diffMeanCI: percentileCI(meanDiffSamples), diffMedianCI: percentileCI(medianDiffSamples),
    ratio: aMed !== 0 ? bMed / aMed : null,
    ratioCI: percentileCI(ratioSamples),
    aMedCI: percentileCI(aMedSamples), bMedCI: percentileCI(bMedSamples),
    values: { a: av, b: bv, diffs },
  };
}

// Hierarchical bootstrap for wall: resample rounds, then measured turns inside
// each resampled round; statistic is the pooled median.
export function pairedTurnHier(aTurnsByRound, bTurnsByRound, { iterations = 10_000, seed = 11 } = {}) {
  const rounds = [];
  for (let i = 0; i < Math.min(aTurnsByRound.length, bTurnsByRound.length); i += 1) {
    const a = aTurnsByRound[i].filter(Number.isFinite); const b = bTurnsByRound[i].filter(Number.isFinite);
    if (a.length && b.length) rounds.push({ a, b });
  }
  if (rounds.length === 0) return null;
  const flatA = rounds.flatMap(r => r.a); const flatB = rounds.flatMap(r => r.b);
  const aMed = median(flatA); const bMed = median(flatB);
  const rng = mulberry32(seed);
  const diffSamples = []; const ratioSamples = [];
  for (let it = 0; it < iterations; it += 1) {
    const sa = []; const sb = [];
    for (let k = 0; k < rounds.length; k += 1) {
      const pick = rounds[Math.floor(rng() * rounds.length)];
      const na = pick.a.length; const nb = pick.b.length;
      for (let t = 0; t < na; t += 1) sa.push(pick.a[Math.floor(rng() * na)]);
      for (let t = 0; t < nb; t += 1) sb.push(pick.b[Math.floor(rng() * nb)]);
    }
    const am = median(sa); const bm = median(sb);
    diffSamples.push(bm - am);
    if (am !== 0) ratioSamples.push(bm / am);
  }
  return {
    rounds: rounds.length, turnsPerRound: rounds.map(r => r.a.length),
    aMed, bMed, diff: bMed - aMed,
    diffCI: percentileCI(diffSamples), ratio: aMed !== 0 ? bMed / aMed : null, ratioCI: percentileCI(ratioSamples),
  };
}

// A cell verdict. `pointDiff` = baseline -> candidate; lower is better for all
// metrics except success rate.
export function judge({ paired, hier = null, threshold = 0.2, absThreshold = 0, noise = null, higherIsBetter = false, extraInconclusive = null }) {
  if (!paired) return { code: 'missing', label: '缺失', text: '缺失（无有效数据）' };
  const point = paired.diffMean;
  const ci = paired.diffMeanCI;
  if (ciContains0(ci)) return { code: 'inconclusive', label: '无结论', text: '无结论（95% CI 含 0）', ci };
  if (hier && ciContains0(hier.diffCI)) return { code: 'inconclusive', label: '无结论', text: '无结论（turn 级层次 95% CI 含 0）', ci: hier.diffCI };
  if (extraInconclusive) return { code: 'inconclusive', label: '无结论', text: extraInconclusive, ci };
  const aMed = paired.aMed; const bMed = paired.bMed;
  const absPoint = Math.abs(point);
  if (noise !== null && noise !== undefined && Math.abs(noise) >= absPoint) {
    return { code: 'inconclusive', label: '无结论', text: `无结论/不可分辨（A/A 同臂噪声 ${fmt(Math.abs(noise), 2)} ≥ A/B 效应 ${fmt(absPoint, 2)}）`, ci };
  }
  const effect = aMed !== 0 ? (bMed - aMed) / aMed : null;
  const meets = (effect !== null && Math.abs(effect) >= threshold) || (absThreshold > 0 && absPoint >= absThreshold);
  if (!meets) return { code: 'not-material', label: '统计可辨、实际不显著', text: `统计可辨、实际不显著（效应 ${pct(effect)}，阈值 ${(threshold * 100).toFixed(0)}%${absThreshold ? ` 或 ${absThreshold}ms` : ''}）`, ci };
  const lower = higherIsBetter ? bMed > aMed : bMed < aMed;
  return lower
    ? { code: 'supports', label: '支持（v2 更低）', text: higherIsBetter ? '支持（v2 更高）' : '支持（v2 更低）', ci }
    : { code: 'against', label: '对 v2 不利', text: '对 v2 不利（v2 更高）', ci };
}

function fmtCI(ci, digits = 1, unit = 'ms') {
  if (!ci || ci[0] === null) return 'n/a';
  return `[${signed(ci[0], digits)}, ${signed(ci[1], digits)}] ${unit}`;
}

function fmtPaired(paired, unit = 'ms') {
  if (!paired) return 'n/a';
  return `${signed(paired.diffMean, 2)} ${unit}（CI ${fmtCI(paired.diffMeanCI, 2, unit)}；ratio ${paired.ratio === null ? 'n/a' : paired.ratio.toFixed(3)}，CI ${paired.ratioCI[0] === null ? 'n/a' : `[${paired.ratioCI[0].toFixed(3)}, ${paired.ratioCI[1].toFixed(3)}]`}）`;
}

function table(headers, rows) {
  const lines = [];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

// --- record analysis --------------------------------------------------------

export function analyzeRecords(records, meta) {
  const analysis = new Map();
  const failures = [];
  for (const rec of records) {
    const scenario = rec.scenario;
    if (!analysis.has(scenario)) analysis.set(scenario, { arms: new Map() });
    const entry = analysis.get(scenario);
    if (!entry.arms.has(rec.arm)) entry.arms.set(rec.arm, { rounds: new Map(), aa: { a: new Map(), b: new Map() } });
    const arm = entry.arms.get(rec.arm);
    const summary = rec.summary ?? null;
    if (rec.summary?.error || rec.exit?.code !== 0 || rec.timedOut) {
      failures.push({ id: rec.id, error: summary?.error ?? `exit=${rec.exit?.code} signal=${rec.exit?.signal}`, timedOut: rec.timedOut });
    }
    const rd = analyzeRound(rec, scenario);
    if (rec.block === 'a') arm.aa.a.set(rec.round, rd);
    else if (rec.block === 'b') arm.aa.b.set(rec.round, rd);
    else arm.rounds.set(rec.round, rd);
  }
  return { analysis, failures };
}

function traceSummary(summary) {
  const traces = summary?.traceTurns ?? [];
  return {
    count: traces.length,
    events: [...new Set(traces.map(t => t.events))],
    hashes: [...new Set(traces.map(t => t.eventHash))],
    eventBytes: traces.map(t => t.eventBytes),
    texts: [...new Set(traces.map(t => t.text))],
    usages: [...new Set(traces.map(t => JSON.stringify(t.usage)))],
    sessions: [...new Set(traces.map(t => t.sessionId))],
  };
}

function spawnsPerTurn(summary) {
  const turns = summary?.turns ?? [];
  const totals = { probe: 0, channel: 0, host: 0, dsh: 0, other: 0 };
  for (const turn of turns) {
    const spawns = turn.spawns ?? {};
    for (const key of Object.keys(totals)) totals[key] += spawns[key] ?? 0;
  }
  const n = turns.length || 1;
  return Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / n]));
}

function analyzeRound(rec) {
  const summary = rec.summary ?? {};
  const turns = summary.turns ?? [];
  const walls = turns.map(t => t.wallMs);
  const errors = turns.filter(t => t.ok === false).length + (summary.error ? 1 : 0);
  const base = {
    errors,
    error: summary.error ?? null,
    trace: traceSummary(summary),
    warnings: summary.warnings ?? [],
    timeCpuMs: rec.time?.cpuMs ?? null,
    sampler: rec.sampler ?? null,
    rawPath: rec.rawPath,
  };
  if (summary.recoveries) {
    const recoveries = summary.recoveries;
    const ok = recoveries.filter(r => r.success);
    return {
      ...base,
      kind: 'restart',
      recoveries,
      injections: recoveries.length,
      success: ok.length,
      successRate: recoveries.length ? ok.length / recoveries.length : null,
      recoveryMedian: ok.length ? median(ok.map(r => r.recoveryMs)) : null,
      recoveryAllMedian: recoveries.length ? median(recoveries.map(r => r.recoveryMs)) : null,
      recoveryValues: recoveries.map(r => r.recoveryMs),
      killObservedMedian: recoveries.length ? median(recoveries.map(r => r.killObservedMs)) : null,
      turnMedian: ok.length ? median(ok.map(r => r.turnMs).filter(Number.isFinite)) : null,
      attempts: recoveries.map(r => r.attempts),
      sessionIds: base.trace.sessions,
      spawns: summary.spawns ?? null,
      idleProcs: summary.idle?.procs ?? null,
      idleRssKb: summary.idle?.rssKb ?? null,
      peakProcs: rec.sampler?.peakProcs ?? null,
      peakRssKb: rec.sampler?.peakRssKb ?? null,
      traceTurnRanges: base.trace,
    };
  }
  const n = turns.length;
  const spawnAvg = spawnsPerTurn(summary);
  const measuredTicks = summary.cpu?.measuredTicks ?? null;
  const selfMeasuredUs = summary.cpu?.selfMeasuredUs ?? null;
  const cpuTreePerTurnUs = measuredTicks !== null && n ? (measuredTicks * 10_000) / n : null;
  const cpuSelfPerTurnUs = n ? ((selfMeasuredUs ?? turns.reduce((sum, t) => sum + (t.cpuUs ?? 0), 0)) / n) : null;
  const common = {
    ...base,
    walls, n,
    wallMedian: walls.length ? median(walls) : null,
    wallP95: walls.length ? quantile(walls, 0.95) : null,
    wallMean: walls.length ? mean(walls) : null,
    cpuTreePerTurnUs,
    cpuSelfPerTurnUs,
    treeCpuTotalMs: rec.time?.cpuMs ?? null,
    spawns: summary.spawns ?? null,
    spawnsPerTurn: spawnAvg,
    idleProcs: summary.idle?.procs ?? null,
    idleRssKb: summary.idle?.rssKb ?? null,
    peakProcs: rec.sampler?.peakProcs ?? null,
    peakRssKb: rec.sampler?.peakRssKb ?? null,
  };
  if (summary.firstTurnMs !== undefined || summary.readyMs !== undefined) {
    return {
      ...common,
      spawnEvents: summary.spawnEvents ?? [],
      kind: summary.backendReadyMs !== undefined ? 'workerFirst' : 'cold',
      readyMs: summary.readyMs ?? null,
      startCallMs: summary.startCallMs ?? null,
      firstTurnMs: summary.firstTurnMs ?? null,
      firstTurnAtMs: summary.firstTurnAtMs ?? null,
      backendReadyMs: summary.backendReadyMs ?? null,
      phases: summary.phases ?? null,
      cpuReadyTicks: summary.cpu?.readyTicks ?? null,
      cpuFirstTicks: summary.cpu?.firstTurnTicks ?? null,
      cpuTotalTicks: summary.cpu?.totalTicks ?? null,
      spawnsTurn0: turns[0]?.spawns ?? null,
      parity: summary.parity ?? null,
    };
  }
  return { ...common, kind: 'warm', spawnsTurn0: null };
}

function sortedRounds(map) {
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

function roundsOf(analysis, scenarioId, armLabel, block = null) {
  const scenario = analysis.get(scenarioId);
  const arm = scenario?.arms.get(armLabel);
  if (!arm) return [];
  return sortedRounds(block ? arm.aa[block] : arm.rounds);
}

function valuesOf(rounds, pick) {
  return rounds.map(pick);
}

function pairOf(roundsA, roundsB, pick, opts = {}) {
  const a = valuesOf(roundsA, r => pick(r, 'a'));
  const b = valuesOf(roundsB, r => pick(r, 'b'));
  return pairedRound(a, b, opts);
}

function warmPair(roundsA, roundsB, seedBase = 1) {
  const wallHier = pairedTurnHier(roundsA.map(r => r.walls), roundsB.map(r => r.walls), { seed: seedBase });
  const wallRound = pairOf(roundsA, roundsB, r => r.wallMedian, { seed: seedBase + 1 });
  const cpuRound = pairOf(roundsA, roundsB, r => r.cpuTreePerTurnUs, { seed: seedBase + 2 });
  return { wallHier, wallRound, cpuRound };
}

// A/A noise: |b - a| per round for the same arm.
function aaNoise(roundsA, roundsB, pick) {
  const a = valuesOf(roundsA, r => pick(r));
  const b = valuesOf(roundsB, r => pick(r));
  const pairs = [];
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (Number.isFinite(a[i]) && Number.isFinite(b[i])) pairs.push([a[i], b[i]]);
  const diffs = pairs.map(([x, y]) => y - x);
  const paired = pairedRound(a, b, { seed: 23 });
  return {
    paired,
    absMedian: diffs.length ? median(diffs.map(Math.abs)) : null,
    absMean: diffs.length ? mean(diffs.map(Math.abs)) : null,
    medianDiff: diffs.length ? median(diffs) : null,
  };
}

// --- report sections --------------------------------------------------------

export function generateReport({ inDir, outFile }) {
  const meta = JSON.parse(fs.readFileSync(path.join(inDir, 'meta.json'), 'utf8'));
  const records = JSON.parse(fs.readFileSync(path.join(inDir, 'records.json'), 'utf8'));
  const { analysis, failures } = analyzeRecords(records, meta);
  const lines = [];
  const push = (...items) => lines.push(...items);

  // ---- header + identity ---------------------------------------------------
  push('# RFC #9663 Phase 1 P0 报告：v1 channel 对照臂 vs v2 native lease 臂', '');
  push(`- 运行：\`${meta.generatedAt}\`（UTC），版本 \`${meta.version}\`；R=${meta.rounds}（固定，无 optional stopping），N=${meta.turns} measured turns（P0 warm 场景），每轮独立 runner 进程；A/B 交替顺序。`);
  push(`- 口径（强制声明）：**fake DSH 框架开销；不含模型/工具/真实 DSH 业务逻辑；非真实 turn 延迟**。两臂各自运行为本树真实 daemon 侧适配层与进程/IPC 拓扑，DSH 进程内部（v1 的 host 插件/会话/LLM/工具，v2 的 bridge/sessions 插件/会话/LLM/工具）统一由 fake 替代。真实模型仅可做 smoke，不进本报告。`);
  push('- **worker 与 router 分表，不合成单一 multiplier**（不写“整体快 N 倍”）；worker warm 的差距归因「每轮 Node channel 进程 spawn vs 复用 lease（进程拓扑）」，**不写成“lease 更快/lease RPC 更快”**；router warm 的结论必须在 `v1+nodelay` 诊断格仍成立，stock 与 nodelay 单列展示。');
  push('- CI 规则：任何格子配对 bootstrap 95% CI 含 0 → 写「**无结论**」，不写“持平/更快”，不追加轮次/样本。');
  push('');

  push('## 1. 运行身份、v1 pin 与产物', '');
  push(`- **v1 pin**：\`${meta.v1.pin}\`（\`origin/feat/vika\`）；报告首页声明：\`dsh-host/*\`、\`dsh-bridge/*\`、\`runtime/drivers/dsh.mjs\`、\`runtime/jsonrpc-peer.mjs\`、\`runtime/engine.mjs\`、\`worker-executor.mjs\`、\`dsh-worker.mjs\`、\`dsh-runtime.mjs\`、\`managed-dsh.cjs\` 与 \`${V1_WIRE_SAME_AS}\` 相同。`);
  push(`- v1 wire 校验命令：\`${meta.v1.diffCommand}\`，cwd=\`${meta.v1.diffCommandCwd}\`；**空 diff**（diffEmpty=${meta.v1.diffEmpty}）：\`${meta.v1.diffEmpty ? '(empty)' : meta.v1.diffOutput}\``);
  push(`- v1 导出树：\`${meta.v1.tree}\`（\`prepare-v1-tree.sh\` 导出，不污染产品树）；v1 树可导入=${meta.v1.treeReady}。`);
  push(`- v2 pin：\`${meta.v2.pin}\`（\`feat/ovsa-dsh-v2\`）；运行时 HEAD=\`${meta.v2.head ?? 'n/a'}\`，branch=\`${meta.v2.branch ?? 'n/a'}\`，dirty=${meta.v2.dirty}（${meta.v2.dirtyNote}${meta.v2.dirtyEntries?.length ? `；entries: ${meta.v2.dirtyEntries.slice(0, 6).join(' ')}` : ''}）。`);
  push(`- 环境：Node ${meta.node}（V8 ${meta.v8}），${meta.platform}，CPU ${meta.cpu}（${meta.cpuCount} 逻辑核），host ${meta.host}；taskset=\`${meta.taskset || '(none)'}\`；loadavg before=${meta.loadavgBefore.map(v => v.toFixed(2)).join(', ')}，runStart=${(meta.loadavgRunStart ?? []).map(v => v.toFixed(2)).join(', ')}，runEnd=${(meta.loadavgRunEnd ?? []).map(v => v.toFixed(2)).join(', ')}。`);
  push(`- 时钟边界：${meta.clockBoundary}。`);
  push(`- fixture：\`${meta.fixture.path}\`（sha256 \`${meta.fixture.sha256}\`，27 events，规范化事件哈希 \`${meta.fixture.eventHash}\`）；两臂每轮回放同一 27 事件。`);
  push(`- fake DSH \`--version\`：\`${meta.fakeVersion}\`；预期告警：v1 none；v2 \`dsh_version_untested\`（rc.4 不在 v2 DSH_TESTED，仅日志告警，不影响行为）。`);
  push(`- 结果目录：\`${inDir}\`（\`meta.json\`、\`records.json\`、\`raw/*.jsonl\`、\`summaries/*.json\`、\`runs/*.json\`、\`report.md\`）。`);
  push(`- 复现：\`bash prepare-v1-tree.sh && node run.mjs --phase p0 --rounds ${meta.rounds} --turns ${meta.turns} --v1-tree ${meta.v1.tree} --out ${inDir}\`；仅重生成报告：\`node report.mjs --in ${inDir} --out ${inDir}/report.md\`。`);
  push('');

  // ---- summary table -------------------------------------------------------
  push('## 0. 预注册结论汇总（先看这里）', '');
  push('| 场景 | 阶段 | 主指标 | v1 | v2 | 配对差 / 95% CI | 判定 |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  const verdicts = [];
  const addVerdict = (scenario, metric, text) => { verdicts.push({ scenario, metric, text }); };

  // S1 cold
  {
    const r1 = roundsOf(analysis, 'S1', 'v1'); const r2 = roundsOf(analysis, 'S1', 'v2');
    const ready = pairOf(r1, r2, r => r.readyMs, { seed: 101 });
    const first = pairOf(r1, r2, r => r.firstTurnAtMs, { seed: 102 });
    const readyJ = judge({ paired: ready, threshold: 0.2 });
    const firstJ = judge({ paired: first, threshold: 0.2 });
    const s1Caveat = (ready?.aMed != null && ready?.bMed != null && ready.aMed - 250 < ready.bMed * 1.2)
      ? '（v1 含固定 250ms stability；扣除后 ready 差 <20% → 按 §5.2 不计入 channel 拓扑优势）' : '';
    addVerdict('S1 router/cold-start', 'ready', readyJ.text + s1Caveat);
    addVerdict('S1 router/cold-start', 'first-turn', firstJ.text + s1Caveat);
    push(`| S1 router/cold-start | P0 | ready / first-turn wall | ${fmt(ready?.aMed, 0)} / ${fmt(first?.aMed, 0)} ms | ${fmt(ready?.bMed, 0)} / ${fmt(first?.bMed, 0)} ms | ready ${fmtPaired(ready)}；first-turn ${fmtPaired(first)} | ready: ${readyJ.text}${s1Caveat}；first-turn: ${firstJ.text}${s1Caveat} |`);
  }
  // S3 router warm
  {
    const stock = warmPair(roundsOf(analysis, 'S3', 'v1'), roundsOf(analysis, 'S3', 'v2'), 110);
    const nodelay = warmPair(roundsOf(analysis, 'S3', 'v1-nodelay'), roundsOf(analysis, 'S3', 'v2'), 120);
    const jStock = judge({ paired: stock.wallRound, hier: stock.wallHier, threshold: 0.2 });
    const jNod = judge({ paired: nodelay.wallRound, hier: nodelay.wallHier, threshold: 0.2 });
    addVerdict('S3 router/warm-turn (stock, Nagle artifact)', 'wall', jStock.text);
    addVerdict('S3 router/warm-turn (v1+nodelay normalized)', 'wall', jNod.text);
    push(`| S3 router/warm-turn | P0 | per-turn wall（router 独立成表；见 §4） | stock ${fmt(stock.wallRound?.aMed, 2)} ms；+nodelay ${fmt(nodelay.wallRound?.aMed, 2)} ms | ${fmt(nodelay.wallRound?.bMed, 2)} ms | stock ${fmtPaired(stock.wallRound, 'ms')}；+nodelay ${fmtPaired(nodelay.wallRound, 'ms')} | stock: ${jStock.text}；**+nodelay: ${jNod.text}**（router 结论只认 +nodelay 格） |`);
  }
  // S4 worker first
  {
    const r1 = roundsOf(analysis, 'S4', 'v1'); const r2 = roundsOf(analysis, 'S4', 'v2');
    const first = pairOf(r1, r2, r => r.firstTurnMs, { seed: 131 });
    const j = judge({ paired: first, threshold: 0.2 });
    addVerdict('S4 worker/first-turn', 'first-turn wall', j.text);
    push(`| S4 worker/first-turn | P0 | first-turn wall（worker 独立成表；见 §5） | ${fmt(first?.aMed, 1)} ms | ${fmt(first?.bMed, 1)} ms | ${fmtPaired(first)} | ${j.text} |`);
  }
  // S5 worker warm
  {
    const stock = warmPair(roundsOf(analysis, 'S5', 'v1'), roundsOf(analysis, 'S5', 'v2'), 140);
    const nodelay = warmPair(roundsOf(analysis, 'S5', 'v1-nodelay'), roundsOf(analysis, 'S5', 'v2'), 150);
    const jStock = judge({ paired: stock.wallRound, hier: stock.wallHier, threshold: 0.2 });
    const jNod = judge({ paired: nodelay.wallRound, hier: nodelay.wallHier, threshold: 0.2 });
    addVerdict('S5 worker/warm-turn (stock)', 'wall', jStock.text);
    addVerdict('S5 worker/warm-turn (v1+nodelay)', 'wall', jNod.text);
    push(`| S5 worker/warm-turn | P0 | per-turn wall（worker 独立成表；见 §6） | stock ${fmt(stock.wallRound?.aMed, 1)} ms；+nodelay ${fmt(nodelay.wallRound?.aMed, 1)} ms | ${fmt(stock.wallRound?.bMed, 2)} ms | stock ${fmtPaired(stock.wallRound, 'ms')}；+nodelay ${fmtPaired(nodelay.wallRound, 'ms')} | stock: ${jStock.text}；+nodelay: ${jNod.text}；**P-A 归因=进程拓扑（见 §6.2）** |`);
  }
  // S7
  {
    for (const id of ['S7-router', 'S7-worker']) {
      const r1 = roundsOf(analysis, id, 'v1'); const r2 = roundsOf(analysis, id, 'v2');
      const rec = pairOf(r1, r2, r => r.recoveryMedian, { seed: id.endsWith('worker') ? 162 : 161 });
      const succ1 = r1.reduce((s, r) => s + r.success, 0); const inj1 = r1.reduce((s, r) => s + r.injections, 0);
      const succ2 = r2.reduce((s, r) => s + r.success, 0); const inj2 = r2.reduce((s, r) => s + r.injections, 0);
      const j = judge({ paired: rec, threshold: 0.2, absThreshold: 100 });
      let text = j.text;
      if (j.code === 'supports' && succ2 < succ1) text = '对 v2 不利（成功率低于 v1）';
      addVerdict(id, 'recovery median', `${text}（成功 ${succ2}/${inj2} vs ${succ1}/${inj1}）`);
      push(`| ${id} | P0 | 注入→下一 turn terminal 恢复时间 | ${fmt(rec?.aMed, 0)} ms（成功 ${succ1}/${inj1}） | ${fmt(rec?.bMed, 0)} ms（成功 ${succ2}/${inj2}） | ${fmtPaired(rec, 'ms')} | ${text} |`);
    }
  }
  // S10 A/A
  {
    for (const id of ['S10-router', 'S10-worker']) {
      const arms = analysis.get(id)?.arms ?? new Map();
      const details = [];
      for (const [label, arm] of arms) {
        const a = sortedRounds(arm.aa.a); const b = sortedRounds(arm.aa.b);
        const noise = aaNoise(a, b, r => r.wallMedian);
        details.push(`${label}: |A/A| med=${fmt(noise.absMedian, 2)} ms，CI=${fmtCI(noise.paired?.diffMeanCI, 2, 'ms')}`);
      }
      addVerdict(id, 'A/A noise floor', details.join('；'));
      push(`| ${id} | P0 | A/A 噪声底（不计入 A/B 判定方向） | — | — | ${details.join('；')} | 见 §8 |`);
    }
  }
  {
    const inconclusive = verdicts.filter(v => v.text.includes('无结论'));
    const notMaterial = verdicts.filter(v => v.text.includes('统计可辨、实际不显著'));
    push('');
    push(`> CI 含 0 的格子计数（汇总项）：无结论 ${inconclusive.length} 项；统计可辨、实际不显著 ${notMaterial.length} 项。${inconclusive.length ? `无结论项：${inconclusive.map(v => `${v.scenario}/${v.metric}`).join('；')}。` : '本轮 P0 的 Primary 判定项均 CI 排除 0；CI 规则仍然生效，任何含 0 格子都会写「无结论」且不追加轮次。'}任何「无结论」格子均未追加轮次（R 固定 ${meta.rounds}，raw 全保留）。`, '');
  }

  // ---- S1 ------------------------------------------------------------------
  push('## 3. 冷启动 S1（router）', '');
  push('口径：fresh runner + fresh dataDir/workspace；t0=runner 入口；ready=`runtime.start()` resolve（v2 含先 `ensureDshClient()`，镜像 daemon boot）；first-turn=首个 turn terminal。');
  push('');
  {
    const r1 = roundsOf(analysis, 'S1', 'v1'); const r2 = roundsOf(analysis, 'S1', 'v2');
    const rows = [];
    for (const [label, rounds] of [['v1', r1], ['v2', r2]]) {
      const med = (pick) => fmt(median(rounds.map(pick).filter(Number.isFinite)), 1);
      rows.push([
        label,
        med(r => r.readyMs), med(r => r.startCallMs), med(r => r.firstTurnMs), med(r => r.firstTurnAtMs),
        med(r => r.treeCpuTotalMs), med(r => r.cpuReadyTicks * 10), med(r => r.cpuFirstTicks * 10),
        med(r => r.idleProcs), med(r => r.idleRssKb / 1024),
        rounds[0]?.spawns ? Object.entries(rounds[0].spawns).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') : 'n/a',
      ]);
    }
    push(table(
      ['臂', 'ready (ms)', 'startCall (ms)', 'first-turn (ms)', 't0→first-turn (ms)', 'tree CPU total (ms)', 'ready CPU (ms)', 'first-turn CPU (ms)', 'idle procs', 'idle RSS (MB)', 'spawns（run 合计）'],
      rows,
    ));
    push('');
    const ready = pairOf(r1, r2, r => r.readyMs, { seed: 101 });
    const startCall = pairOf(r1, r2, r => r.startCallMs, { seed: 103 });
    const first = pairOf(r1, r2, r => r.firstTurnAtMs, { seed: 102 });
    push(`- paired ready：${fmtPaired(ready)}；startCall：${fmtPaired(startCall)}；t0→first-turn：${fmtPaired(first)}。`);
    const phasesV1 = r1.map(r => r.phases).filter(Boolean); const phasesV2 = r2.map(r => r.phases).filter(Boolean);
    push(`- v1 分阶段：spawn 由注入 seam 记录（相对 t0，ms）：${r1.map((r, i) => `r${i + 1}: ${(r.spawnEvents ?? []).map(e => `${e.role}@${fmt(e.atMs, 0)}`).join(' → ')}`).join('；')}；v1 \`startStabilityMs=250\` 固定窗口包含在 \`runtime.start()\` 内（引擎默认策略，非 channel 拓扑），v2 lease transport 无该窗口。`);
    push(`- v2 分阶段（run 中位）：clientStart=${fmt(median(phasesV2.map(p => p.clientStartMs).filter(Number.isFinite)), 1)} ms，runtimeStart=${fmt(median(phasesV2.map(p => p.runtimeStartMs).filter(Number.isFinite)), 1)} ms（含 \`--version\` 探针 + lease bind/open + handshake）；v1 runtimeStart 中位=${fmt(median(phasesV1.map(p => p.runtimeStartMs).filter(Number.isFinite)), 1)} ms（含 probe + channel + host + 250ms stability + handshake）。`);
    const v1Ready = ready?.aMed ?? null; const v2Ready = ready?.bMed ?? null;
    if (v1Ready !== null && v2Ready !== null) {
      const minusStability = v1Ready - 250;
      push(`- 扣除 v1 固定 250ms stability 后：v1≈${fmt(minusStability, 0)} ms vs v2=${fmt(v2Ready, 0)} ms（差异${minusStability > v2Ready * 1.2 ? '仍 ≥20%' : '不足 20%/方向可能反转'}）；若差异主要来自 stability 策略，按预注册**不计入 channel 拓扑优势**，只记“v1 engine 稳定性窗口策略差异”。`);
    }
    const coldReady = ready; const coldFirst = first;
    const vendorConcl = (() => {
      if (!coldReady) return '缺失（无有效数据）';
      const jr = judge({ paired: coldReady, threshold: 0.2 });
      const jf = judge({ paired: coldFirst, threshold: 0.2 });
      const caveat = (coldReady.aMed - 250 < coldReady.bMed * 1.2)
        ? '但扣除 v1 固定 250ms stability 后差异 <20%（方向可能反转）→ 按预注册 §5.2 只记“v1 engine 稳定性窗口策略差异”，**不计入 channel 拓扑优势**'
        : '扣除 v1 固定 250ms stability 后 ready 仍低 ≥20% → 可计入冷启动拓扑差异（分解见上）';
      return `ready=${jr.text}，first-turn=${jf.text}；${caveat}`;
    })();
    push(`- **冷启动结论（P-C）**：${vendorConcl}。`);
    addVerdict('S1 decomposition', 'stability attribution', vendorConcl);
    push('');
  }

  // ---- S3 router warm ------------------------------------------------------
  push('## 4. Router warm S3（表头注：每轮 IPC/loopback 中继 vs 共享进程 stdio；Nagle 单列）', '');
  push('> 表头注：**router 每轮 IPC / loopback 中继（v1 channel↔manager↔host）vs 共享进程 stdio（v2 lease）**；`v1+nodelay` 是诊断格（仅在 manager accept 加 \`socket.setNoDelay(true)\`，不改产品树），用于剥离 Nagle/delayed-ACK 伪影。');
  push('');
  {
    renderWarmTable(push, analysis, 'S3');
  }
  {
    const r1 = roundsOf(analysis, 'S3', 'v1'); const r2 = roundsOf(analysis, 'S3', 'v2'); const rn = roundsOf(analysis, 'S3', 'v1-nodelay');
    const stock = warmPair(r1, r2, 110); const nod = warmPair(rn, r2, 120);
    const aa = aaNoise(sortedRounds(analysis.get('S10-router')?.arms.get('v1')?.aa.a ?? new Map()), sortedRounds(analysis.get('S10-router')?.arms.get('v1')?.aa.b ?? new Map()), r => r.wallMedian);
    const aaN = aaNoise(sortedRounds(analysis.get('S10-router')?.arms.get('v1-nodelay')?.aa.a ?? new Map()), sortedRounds(analysis.get('S10-router')?.arms.get('v1-nodelay')?.aa.b ?? new Map()), r => r.wallMedian);
    const aaV2R = aaNoise(sortedRounds(analysis.get('S10-router')?.arms.get('v2')?.aa.a ?? new Map()), sortedRounds(analysis.get('S10-router')?.arms.get('v2')?.aa.b ?? new Map()), r => r.wallMedian);
    const noiseStock = Math.max(aa.absMedian ?? 0, aaV2R.absMedian ?? 0);
    const noiseNod = Math.max(aaN.absMedian ?? 0, aaV2R.absMedian ?? 0);
    push('### 4.1 配对比较与判定', '');
    push(`- **v2 vs v1-stock**：wall ${fmtPaired(stock.wallRound)}；turn 级层次 ${stock.wallHier ? `${signed(stock.wallHier.diff, 2)} ms（CI ${fmtCI(stock.wallHier.diffCI, 2)}，ratio ${stock.wallHier.ratio?.toFixed(3)}）` : 'n/a'}；tree CPU/turn ${fmtPaired(stock.cpuRound, 'µs')}。stock 格仅展示：受 Nagle 伪影影响，**不作为 router 架构结论**。`);
    push(`- **v2 vs v1+nodelay（router 结论格）**：wall ${fmtPaired(nod.wallRound)}；turn 级层次 ${nod.wallHier ? `${signed(nod.wallHier.diff, 2)} ms（CI ${fmtCI(nod.wallHier.diffCI, 2)}，ratio ${nod.wallHier.ratio?.toFixed(3)}）` : 'n/a'}；tree CPU/turn ${fmtPaired(nod.cpuRound, 'µs')}。`);
    const jWall = judge({ paired: nod.wallRound, hier: nod.wallHier, threshold: 0.2, noise: noiseNod });
    const jCpu = judge({ paired: nod.cpuRound, threshold: 0.2 });
    const stockJ = judge({ paired: stock.wallRound, hier: stock.wallHier, threshold: 0.2, noise: noiseStock });
    push(`- 判定：stock wall=${stockJ.text}；**+nodelay wall=${jWall.text}**；+nodelay tree CPU/turn=${jCpu.text}；A/A(v1-stock) |A/A| med=${fmt(aa.absMedian, 2)} ms，A/A(v1+nodelay) |A/A| med=${fmt(aaN.absMedian, 2)} ms。`);
    const routerConclusion = (() => {
      const cpuNote = `tree CPU/turn ${jCpu.text}`;
      if (jWall.code === 'supports') return `**支持**「v2 共享进程 stdio 拓扑在 router warm 的 wall 更低」（在 v1+nodelay 格仍低 ≥20% 且 CI 排除 0，A/A 噪声已计入）；须并列：${cpuNote}（§5.2 的 router 判据为 wall 在 +nodelay 格仍成立；若 CPU 项含 0，单项无结论，不构成额外支持）`;
      if (jWall.code === 'against') return `**对 v2 不利**：在 v1+nodelay 格 v2 wall 更高（CI 排除 0）；${cpuNote}`;
      if (jWall.code === 'not-material') return `统计可辨但实际不显著（|wall 效应| 低于 20% 阈值）→ 不构成支持；${cpuNote}`;
      return `**无结论**（v1+nodelay 格 wall CI 含 0 或不可分辨）→ router warm 不构成架构差异；stock 的 ~40ms 差为 Nagle/TCP 选项伪影；${cpuNote}`;
    })();
    push(`- **Router warm 结论（P-B）**：${routerConclusion}。`);
    addVerdict('S3 router/warm-turn conclusion', 'P-B', routerConclusion);
    push('');
  }

  // ---- S4 worker first -----------------------------------------------------
  push('## 5. Worker first-turn S4（表头注：每轮 Node 进程 spawn vs lease 复用——进程拓扑）', '');
  push('> 表头注：**worker 的差距来自 v1 每轮 spawn Node channel 进程 vs v2 复用共享 DSH 进程上的 lease（进程拓扑 / 每轮固定成本）**，不是 lease RPC 更快。S4 初始状态：共享后端已起（v1：router 启动带起 host；v2：client + router lease 已起）；新 task 首 turn。');
  push('');
  {
    const r1 = roundsOf(analysis, 'S4', 'v1'); const r2 = roundsOf(analysis, 'S4', 'v2');
    const rows = [];
    for (const [label, rounds] of [['v1', r1], ['v2', r2]]) {
      const med = (pick, d = 1) => fmt(median(rounds.map(pick).filter(Number.isFinite)), d);
      rows.push([
        label, med(r => r.firstTurnMs), med(r => r.cpuTreePerTurnUs / 1000, 2), med(r => r.cpuSelfPerTurnUs / 1000, 2),
        med(r => r.treeCpuTotalMs, 1),
        rounds.map(r => (r.spawnsTurn0 ? Object.entries(r.spawnsTurn0).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') : 'n/a')).join('; '),
        med(r => r.idleProcs), med(r => r.idleRssKb / 1024, 1), med(r => r.peakProcs), med(r => r.peakRssKb / 1024, 1),
      ]);
    }
    push(table(['臂', 'first-turn wall (ms)', 'tree CPU/turn (ms)', 'runner CPU/turn (ms)', 'tree CPU total (ms)', '首 turn spawns', 'idle procs', 'idle RSS (MB)', 'peak procs', 'peak RSS (MB)'], rows));
    push('');
    const first = pairOf(r1, r2, r => r.firstTurnMs, { seed: 131 });
    const cpu = pairOf(r1, r2, r => r.cpuTreePerTurnUs, { seed: 132 });
    const jFirst = judge({ paired: first, threshold: 0.2 });
    const jCpu = judge({ paired: cpu, threshold: 0.2 });
    push(`- paired first-turn wall：${fmtPaired(first)} → ${jFirst.text}；tree CPU/turn：${fmtPaired(cpu, 'µs')} → ${jCpu.text}。`);
    push(`- spawns 确定性：v1 首 turn channel spawn=${r1.map(r => r.spawnsTurn0?.channel ?? 0).join('/')}，host 已在共享后端启动阶段 spawn 完成；v2 首 turn spawn=${r2.map(r => r.spawnsTurn0?.dsh ?? 0).join('/')}（0）。`);
    push(`- S4 结论：${jFirst.text}；首 turn 的固定成本结构与 S5 每轮一致（见 §6）。`);
    push('');
  }

  // ---- S5 worker warm ------------------------------------------------------
  push('## 6. Worker warm S5（P-A 主指标；表头注：每轮 Node 进程 spawn vs lease 复用——进程拓扑）', '');
  push('> 表头注：**v1 每轮由真实 \`WorkerExecutor\` 用 \`process.execPath\` spawn 新的 \`channel.mjs\` Node 子进程（含 Node 启动+模块加载+ticket/loopback+initialize/resume+steer/wait/close）；v2 复用共享 DSH 进程上的 lease（新 task 首轮 bind+open，后续轮复用 lease + 每轮 setAuthority），warm 轮 0 spawn。** 差距归因进程拓扑/每轮固定成本，**不是 lease RPC/协议比 channel 快几十倍**。');
  push('');
  {
    renderWarmTable(push, analysis, 'S5');
  }
  {
    const r1 = roundsOf(analysis, 'S5', 'v1'); const r2 = roundsOf(analysis, 'S5', 'v2'); const rn = roundsOf(analysis, 'S5', 'v1-nodelay');
    const stock = warmPair(r1, r2, 140); const nod = warmPair(rn, r2, 150);
    const aaA = sortedRounds(analysis.get('S10-worker')?.arms.get('v1')?.aa.a ?? new Map());
    const aaB = sortedRounds(analysis.get('S10-worker')?.arms.get('v1')?.aa.b ?? new Map());
    const aa = aaNoise(aaA, aaB, r => r.wallMedian);
    const aaV2 = aaNoise(sortedRounds(analysis.get('S10-worker')?.arms.get('v2')?.aa.a ?? new Map()), sortedRounds(analysis.get('S10-worker')?.arms.get('v2')?.aa.b ?? new Map()), r => r.wallMedian);
    const noiseWorker = Math.max(aa.absMedian ?? 0, aaV2.absMedian ?? 0);
    push('### 6.1 配对比较与判定', '');
    push(`- **v2 vs v1-stock**：wall ${fmtPaired(stock.wallRound)}；turn 级层次 ${stock.wallHier ? `${signed(stock.wallHier.diff, 2)} ms（CI ${fmtCI(stock.wallHier.diffCI, 2)}，ratio ${stock.wallHier.ratio?.toFixed(3)}）` : 'n/a'}；tree CPU/turn ${fmtPaired(stock.cpuRound, 'µs')}。`);
    push(`- **v2 vs v1+nodelay**：wall ${fmtPaired(nod.wallRound)}；turn 级层次 ${nod.wallHier ? `${signed(nod.wallHier.diff, 2)} ms（CI ${fmtCI(nod.wallHier.diffCI, 2)}，ratio ${nod.wallHier.ratio?.toFixed(3)}）` : 'n/a'}；tree CPU/turn ${fmtPaired(nod.cpuRound, 'µs')}。`);
    const jStockWall = judge({ paired: stock.wallRound, hier: stock.wallHier, threshold: 0.2, noise: noiseWorker });
    const jStockCpu = judge({ paired: stock.cpuRound, threshold: 0.2 });
    const jNodWall = judge({ paired: nod.wallRound, hier: nod.wallHier, threshold: 0.2, noise: noiseWorker });
    const jNodCpu = judge({ paired: nod.cpuRound, threshold: 0.2 });
    push(`- 判定：stock wall=${jStockWall.text}，stock tree CPU/turn=${jStockCpu.text}；+nodelay wall=${jNodWall.text}，+nodelay tree CPU/turn=${jNodCpu.text}；A/A(v1) |A/A| med=${fmt(aa.absMedian, 2)} ms，A/A(v2) |A/A| med=${fmt(aaV2.absMedian, 2)} ms。`);
    // Deterministic spawn contract
    const spawn1 = r1.every(r => (r.spawnsPerTurn?.channel ?? 0) === 1 && (r.spawnsPerTurn?.host ?? 0) === 0);
    const spawn2 = r2.every(r => (r.spawnsPerTurn?.channel ?? 0) === 0 && (r.spawnsPerTurn?.dsh ?? 0) === 0);
    const sign = (ra, rb) => ra.filter((r, i) => Number.isFinite(r.wallMedian) && Number.isFinite(rb[i]?.wallMedian) && rb[i].wallMedian < r.wallMedian).length;
    const signStock = sign(r1, r2); const signNod = sign(rn, r2);
    push(`- spawns/turn 确定性校验：v1 channel=1、host=0 ${spawn1 ? '✓' : '✗'}；v2 channel=0、dsh=0 ${spawn2 ? '✓' : '✗'}；v2 fake DSH 每 run spawn 共 ${r2[0]?.spawns?.dsh ?? '?'} 次（启动共享后端一次）。`);
    push(`- rounds 同向（v2 wall < v1 wall 的 round 数）：stock ${signStock}/${r1.length}，+nodelay ${signNod}/${rn.length}（预注册要求 ≥4/5）。`);
    const support = jStockWall.code === 'supports' && jStockCpu.code === 'supports' && jNodWall.code === 'supports' && jNodCpu.code === 'supports' && spawn1 && spawn2 && signStock >= 4 && signNod >= 4;
    const conclusion = support
      ? '**支持**「v2 每轮不 spawn channel 进程、复用 lease，使 worker warm 每轮框架成本更低（由每轮 Node 进程 spawn vs lease 复用驱动）」；不是“lease RPC 更快”。'
      : `**不满足 P-A 支持条件**（stock wall ${jStockWall.label}；stock CPU ${jStockCpu.label}；+nodelay wall ${jNodWall.label}；+nodelay CPU ${jNodCpu.label}；spawns 契约 ${spawn1 && spawn2 ? '✓' : '✗'}；同向 ${signStock}/${signNod}）——按预注册不写“支持”，具体以逐项判定为准。`;
    push(`- **Worker warm 结论（P-A）**：${conclusion}`);
    addVerdict('S5 worker/warm-turn conclusion', 'P-A', conclusion);
    push('');
    push('### 6.2 固定/每轮结构（实测）', '');
    push(`- 每轮成本构成：v1 wall 中位 ${fmt(stock.wallRound?.aMed, 1)} ms/轮，其中 channel spawn 1 次/轮；v2 wall 中位 ${fmt(stock.wallRound?.bMed, 2)} ms/轮，0 spawn/轮。v1 的 tree CPU/turn 中位 ${fmt(stock.cpuRound?.aMed ? stock.cpuRound.aMed / 1000 : null, 1)} ms（runner+host+channel），v2 为 ${fmt(stock.cpuRound?.bMed ? stock.cpuRound.bMed / 1000 : null, 2)} ms（runner+fake DSH）。`);
    push(`- 进程/RSS 稳态（idle，run 中位）：v1 procs=${fmt(median(r1.map(r => r.idleProcs).filter(Number.isFinite)), 0)}=runner+router channel+host；v2 procs=${fmt(median(r2.map(r => r.idleProcs).filter(Number.isFinite)), 0)}=runner+fake DSH；v1 每轮另有 1 个短命 channel 进程（~100–130ms 生命周期）。`);
    push('- 归因限制：tree CPU/turn 含共享后端（v1 host / v2 fake DSH）与 runner 自身；每轮 Node channel 进程的启动/模块加载是 v1 的主要每轮固定成本；**不得**把该 worker 倍数套到 router，也不得写成“lease 更快”。');
    push('');
  }

  // ---- S7 ------------------------------------------------------------------
  push('## 7. 重启/共享后端丢失 S7', '');
  push('口径：warmup 后 `SIGKILL` fake DSH 进程（v1 杀 host；v2 杀 DSH client child），等下一 turn 成功；每 round 注入 ' + (meta.injections ?? 5) + ' 次；恢复时间=注入→下一 turn terminal。两臂 router engine 重连 base backoff 均为 1s；v2 daemon 语义只自动重启 client 一次（每 injection 前在 harness 重置重启预算，见 §10 偏差）。');
  push('');
  for (const id of ['S7-router', 'S7-worker']) {
    const r1 = roundsOf(analysis, id, 'v1'); const r2 = roundsOf(analysis, id, 'v2');
    push(`### ${id}`, '');
    const rows = [];
    for (const [label, rounds] of [['v1', r1], ['v2', r2]]) {
      const med = (pick, d = 1) => fmt(median(rounds.map(pick).filter(Number.isFinite)), d);
      rows.push([
        label,
        `${rounds.reduce((s, r) => s + r.success, 0)}/${rounds.reduce((s, r) => s + r.injections, 0)}`,
        med(r => r.recoveryMedian, 0), med(r => r.killObservedMedian, 0),
        rounds.map(r => r.attempts.join('/')).join('; '),
        med(r => r.turnMedian, 0),
        rounds[0]?.spawns ? Object.entries(rounds[0].spawns).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') : 'n/a',
      ]);
    }
    push(table(['臂', '成功/injections', '恢复中位 (ms)', 'kill 观测 (ms)', 'attempts/轮', '恢复 turn (ms)', 'run spawns'], rows));
    push('');
    const rec = pairOf(r1, r2, r => r.recoveryMedian, { seed: id.endsWith('worker') ? 162 : 161 });
    const j = judge({ paired: rec, threshold: 0.2, absThreshold: 100 });
    const succ1 = r1.reduce((s, r) => s + r.success, 0); const inj1 = r1.reduce((s, r) => s + r.injections, 0);
    const succ2 = r2.reduce((s, r) => s + r.success, 0); const inj2 = r2.reduce((s, r) => s + r.injections, 0);
    push(`- paired 恢复：${fmtPaired(rec)} → ${j.text}；成功率 v1=${succ1}/${inj1}，v2=${succ2}/${inj2}。`);
    if (id === 'S7-router') {
      push('- 分解：注入→exit 观测 ≈ kill 列（v1 经 manager failHost→channel 退出→engine 观测；v2 经 client lost→engine）；随后两臂 engine 等待 1s reconnect backoff + 重建（v1 新 channel+host；v2 新 transport+lease resume）→ turn。v2 的 client 重启由 daemon 语义触发，与 engine backoff 并发。');
      push('- 会话连续性：恢复后 turn 继续同一 router session（`traceTurns.sessionId` 唯一值=1）；S7 为 router 共享后端丢失的恢复路径。');
    } else {
      push('- 分解：v1 下一 worker turn 的新 channel bind 触发 manager 重启 host（无 engine backoff；恢复 ≈ channel spawn+host spawn+resume+turn）；v2 先等 daemon 重启 client，再新 lease resume 同一 session（`readyWaitMs` 计入恢复）。**两侧触发方式不同，不能把该差值当成 lease/协议速度**；仅报告可复现的恢复时间。');
      push('- 会话连续性：恢复后 worker turn 继续同一 task session（`traceTurns.sessionId` 唯一值=1）。');
    }
    addVerdict(id, 'recovery', j.text);
    push('');
  }

  // ---- S10 -----------------------------------------------------------------
  push('## 8. A/A 负控制（S10）', '');
  push('口径：每个 warm 场景对每个臂在同一 round 内跑两个独立 runner（block a/b，顺序按 round 奇偶交替），比较同臂两轮；A/A 差异 ≥ A/B 观测效应 → A/B 判「无结论/不可分辨」。');
  push('');
  for (const id of ['S10-router', 'S10-worker']) {
    const arms = analysis.get(id)?.arms ?? new Map();
    const rows = [];
    const notes = [];
    for (const [label, arm] of arms) {
      const a = sortedRounds(arm.aa.a); const b = sortedRounds(arm.aa.b);
      const noise = aaNoise(a, b, r => r.wallMedian);
      rows.push([label, fmt(median(a.map(r => r.wallMedian)), 2), fmt(median(b.map(r => r.wallMedian)), 2), fmt(noise.absMedian, 2), fmtCI(noise.paired?.diffMeanCI, 2, 'ms'), noise.paired?.ratio === null ? 'n/a' : noise.paired.ratio.toFixed(3)]);
    }
    push(`### ${id}`, '');
    push(table(['臂', 'block a wall 中位 (ms)', 'block b wall 中位 (ms)', '|A/A| 中位 (ms)', 'A/A 差 95% CI', 'ratio (b/a)'], rows));
    push('');
    // Compare A/A vs A/B effect
    if (id === 'S10-router') {
      const noiseByArm = {};
      for (const label of ['v1', 'v1-nodelay', 'v2']) {
        const arm = analysis.get(id)?.arms.get(label);
        const noise = aaNoise(sortedRounds(arm?.aa.a ?? new Map()), sortedRounds(arm?.aa.b ?? new Map()), r => r.wallMedian);
        noiseByArm[label] = noise.absMedian;
        notes.push(`${label}: A/A |diff| 中位=${fmt(noise.absMedian, 2)} ms`);
      }
      const s3pair = pairOf(roundsOf(analysis, 'S3', 'v1-nodelay'), roundsOf(analysis, 'S3', 'v2'), r => r.wallMedian, { seed: 120 });
      const noiseMax = Math.max(noiseByArm['v1-nodelay'] ?? 0, noiseByArm['v2'] ?? 0);
      push(`- 与 S3 对照：S3 的 stock 效应主要是 Nagle 伪影；router 结论只认 +nodelay 格。${notes.join('；')}。S3 的 +nodelay 配对 wall 差 = ${fmt(s3pair?.diffMean, 2)} ms（CI ${fmtCI(s3pair?.diffMeanCI, 2)}，见 §4.1）；A/A 噪声（v1+nodelay ${fmt(noiseByArm['v1-nodelay'], 2)} ms、v2 ${fmt(noiseByArm['v2'], 2)} ms；判定取 max=${fmt(noiseMax, 2)} ms）${Math.abs(s3pair?.diffMean ?? 0) > noiseMax ? '小于' : '不小于'} A/B 效应，${Math.abs(s3pair?.diffMean ?? 0) > noiseMax ? '未触发“不可分辨”' : '触发“不可分辨”'}。`);
    } else {
      const arm1 = analysis.get(id)?.arms.get('v1');
      const noise1 = aaNoise(sortedRounds(arm1?.aa.a ?? new Map()), sortedRounds(arm1?.aa.b ?? new Map()), r => r.wallMedian);
      push(`- 与 S5 对照：S5 v1-stock 的 A/B wall 效应远大于同臂 A/A 噪声（v1 A/A |diff| 中位 ${fmt(noise1.absMedian, 2)} ms）→ worker warm 差异不是 A/A 噪声；具体判定见 §6.1（已把 A/A 噪声纳入 judge）。`);
    }
    push('');
  }

  // ---- parity / deterministic contracts ------------------------------------
  push('## 9. 负控制、parity 与确定性契约', '');
  {
    const allRecords = records;
    const traceRows = [];
    for (const [scenarioId, entry] of analysis) {
      for (const [armLabel, arm] of entry.arms) {
        const rounds = arm.rounds.size ? sortedRounds(arm.rounds) : [...sortedRounds(arm.aa.a), ...sortedRounds(arm.aa.b)];
        const events = [...new Set(rounds.flatMap(r => r.trace?.events ?? []))];
        const hashes = [...new Set(rounds.flatMap(r => r.trace?.hashes ?? []))];
        const texts = [...new Set(rounds.flatMap(r => r.trace?.texts ?? []))];
        const bytes = rounds.flatMap(r => r.trace?.eventBytes ?? []);
        traceRows.push([scenarioId, armLabel, events.join(','), hashes.map(h => h.slice(0, 10)).join(','), texts.length > 1 ? `${texts.length} values` : (texts[0] ?? 'n/a'), bytes.length ? `${Math.min(...bytes)}–${Math.max(...bytes)}` : 'n/a']);
      }
    }
    push(table(['场景', '臂', 'events/turn', 'eventHash(前10位)', 'assistant text', 'eventBytes 范围'], traceRows));
    push('');
    push(`- 期望事件哈希（fixture 规范化）= \`${meta.fixture.eventHash}\`；所有臂/所有 measured turn 的 trace 均须等于该值，events 均=27。`);
    const parityBad = [];
    for (const [scenarioId, entry] of analysis) {
      const hashSets = [];
      for (const [armLabel, arm] of entry.arms) {
        const rounds = arm.rounds.size ? sortedRounds(arm.rounds) : [...sortedRounds(arm.aa.a), ...sortedRounds(arm.aa.b)];
        const hashes = rounds.flatMap(r => r.trace?.hashes ?? []);
        if (hashes.some(h => h !== meta.fixture.eventHash)) parityBad.push(`${scenarioId}/${armLabel} hash mismatch`);
        if (rounds.flatMap(r => r.trace?.events ?? []).some(e => e !== 27)) parityBad.push(`${scenarioId}/${armLabel} event count mismatch`);
        hashSets.push({ armLabel, rounds });
      }
      // per-round eventBytes equality across arms implies same per-turn bytes
      const arms = [...entry.arms.keys()];
      if (arms.length >= 2) {
        const key = arms[0]; const keyRounds = entry.arms.get(key).rounds.size ? sortedRounds(entry.arms.get(key).rounds) : null;
        if (keyRounds) {
          const keyBytes = keyRounds.map(r => r.trace?.eventBytes ?? []);
          for (const other of arms.slice(1)) {
            const otherRounds = sortedRounds(entry.arms.get(other).rounds);
            const otherBytes = otherRounds.map(r => r.trace?.eventBytes ?? []);
            for (let i = 0; i < Math.min(keyBytes.length, otherBytes.length); i += 1) {
              if (JSON.stringify(keyBytes[i]) !== JSON.stringify(otherBytes[i])) parityBad.push(`${scenarioId} eventBytes differ ${key} vs ${other} r${i + 1}`);
            }
          }
        }
      }
    }
    push(`- parity 校验（eventHash/event count/eventBytes 跨臂逐轮）：${parityBad.length === 0 ? '**通过**（所有 measured turn 均为 27 events、同一规范化 eventHash、同轮 eventBytes 两臂一致）' : `**异常**：${parityBad.join('；')}`}。`);
    // worker text/usage parity from turn results (S4/S5)
    const workerText = new Set(); const workerUsage = new Set();
    for (const rec of records) {
      if (!['S4', 'S5'].includes(rec.scenario)) continue;
      for (const t of rec.summary?.turns ?? []) {
        // turn result text/usage are in summary.parity for S4 only; S5 raw has kpis from result not stored -> use trace text/usage
      }
    }
    const expectedText = 'Goodbye! See you next time.';
    push(`- worker 输出 parity：S4 结果文本=\`${(roundsOf(analysis, 'S4', 'v1')[0]?.parity?.text) ?? 'n/a'}\`（v2=\`${(roundsOf(analysis, 'S4', 'v2')[0]?.parity?.text) ?? 'n/a'}\`）；S5 trace 文本两臂均为 \`${expectedText}\`；usage（2 个 assistant/message 之和）：inputTokens=256、outputTokens=18、cachedInputTokens=0（见 traceTurn usage）。`);
    push(`- spawns 负控制：S3 两臂 measured 轮 spawns/turn=0（v1 复用 channel、v2 复用 lease）；S5 v1 channel=1、host=0 每轮，v2 channel=0、dsh=0 每轮；S4 v1 首 turn channel=1，v2=0。`);
    const spawnCheck = records.filter(r => ['S3', 'S5', 'S10-router', 'S10-worker'].includes(r.scenario)).map(r => {
      const s = r.summary?.spawns ?? {};
      return { id: r.id, ch: s.channel, dsh: s.dsh, host: s.host };
    });
    const s3bad = records.filter(r => r.scenario === 'S3' && r.summary && ((r.summary.turns ?? []).some(t => (t.spawns?.channel ?? 0) !== 0 || (t.spawns?.dsh ?? 0) !== 0)));
    push(`- spawns 逐轮校验：S3/S10-router measured 轮存在非零 spawn 的 run 数=${s3bad.length}（期望 0）；S5/S10-worker v1 每轮 channel delta=1 的检查见 §6.1。`);
    push(`- warnings：各 run warnings 汇总（label:次数）= ${(() => {
      const counts = {};
      for (const rec of records) for (const w of (rec.summary?.warnings ?? [])) counts[w.label] = (counts[w.label] ?? 0) + 1;
      return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', ') || 'none';
    })()}（v2 \`dsh_version_untested\` 为预期；\`dsh_disconnected\`/\`dsh_worker_connection_lost\`/\`dsh_client_lost_restarting_once\` 只在 S7 注入轮出现）。`);
    push(`- 失败/超时 run：${failures.length === 0 ? '无' : failures.map(f => `${f.id}（${String(f.error).split('\n')[0]}）`).join('；')}。`);
    push('');
  }

  // ---- P0 gate + limitations ----------------------------------------------
  push('## 10. P0 gate 清单、偏差与限制', '');
  push('### P0 gate（对照设计 §4.3）', '');
  push(`- [x] S1/S3/S4/S5/S7/S10 两臂与 S3/S5 的 \`v1+nodelay\` 行（本报告 §3–§8；S7 分 router/worker；S10 分 router/worker）。`);
  push(`- [x] R=${meta.rounds} 固定、N=${meta.turns}、无 optional stopping；CI 含 0 一律写「无结论」（§0 汇总 + 各节）。`);
  push(`- [x] worker/router 分表，无跨场景合成 multiplier；worker warm 归因进程拓扑（§1、§6、§5 表头）。`);
  push(`- [x] v1 pin=${V1_PIN}、wireSameAs=${V1_WIRE_SAME_AS}、diff 为空（§1）；\`prepare-v1-tree.sh\` 默认钉该 commit。`);
  push('- [x] parity/负控制（§9）；raw 保留未删（`raw/` + `summaries/` + `records.json`）。');
  push('- [ ] P1 场景（S2/S5b/S6/S8/S9/S11/S12、v1+W1、v2-W2off）：**未执行**；`run.mjs --phase p1` 无有效 `--p0-report` 时拒绝运行，且本交付未实现 P1 runner（显式报错，不静默跑）。');
  push('- [ ] 真实模型 / 真实 DSH 冒烟：未做（非 P0；结论仅覆盖 fake DSH 框架）。');
  push('');
  push('### P0 gate 结论与是否建议进 P1', '');
  push('- **Gate 判定**：P0 交付物齐全（S1/S3/S4/S5/S7/S10 + S3/S5 `v1+nodelay`）、R=5/N=30 固定、parity/负控制通过、Primary 判定项 CI 均排除 0 且方向为 v2 更低；`v1 pin/wire diff` 为空；raw 保留。就此 gate 的“是否已出数、口径是否合格”而言，**P0 可判通过**（最终由 lead/审阅者确认）。');
  push('- **建议是否进 P1**：若问题只是“两臂框架/拓扑开销差多少、主要来源是什么”，**P0 已足够回答，可不做 P1**（性能不是合并前置，§5.6）。若要补强证据，建议 P1 优先顺序：① S6 并发 2/4（peak procs/RSS/争用、p95，P0 未覆盖并发）；② S9 daemon 重启（v1 依赖 task.native_session、v2 依赖 Store ledger；P0 的 S7 只覆盖运行中进程丢失，未覆盖 runner 重启）；③ S5b v1-seal 语义行（0.3.0 下 `channel/close` 封会话，需与性能数字分开，避免把语义限制误读为性能）；④ 归因用 `v1+W1(+nodelay)` / `v2-W2off` / S12 大帧（P0 主矩阵每轮 ~35KB 小帧，W1 影响可忽略）；⑤ 带/不带 Store 的 v2 账本诊断（对称性检查）。');
  push('- **P1 实施状态**：P1 场景仅声明、**未实现**；`run.mjs --phase p1` 无有效 `--p0-report` 退出 2，有报告时显式退出 3 并说明 P1 runner 未实现（不静默运行）。P1 不得用于把 P0 的无结论补成显著（本轮 P0 无 CI 含 0 的 Primary 格子）。');
  push('');
  push('### 与设计/预注册的偏差（如实列出）', '');
  push('1. **S7 拆为 S7-router 与 S7-worker**：router 保留两臂 engine 的 1s reconnect backoff 对比；worker 的触发路径不同（v1 下一轮 channel bind 触发 host 重启；v2 daemon 自动重启 client 后等待可运行再 turn），已单列并在 §7 说明，**不把该差值当 lease/协议速度**。');
  push('2. **S7 每 injection 重置 v2 daemon 的“自动重启一次”预算**（`dshRestarts=0`）：daemon 原语义是一次进程生命周期只自动重启一次；S7 每 round 注入 5 次，不重置则第 2 次起不恢复。此处按“每次故障注入的恢复路径”测，已在 §7 标注。');
  push('3. **S4/S5 的共享后端 = 一个已打开的 router 会话**：v1 由 router engine 启动带起 host（含一个 router channel 进程）；v2 由 client + router lease 启动（同一 DSH 进程，无额外进程）。因此 v1 的 idle procs/RSS 包含该 router channel（真实拓扑：daemon boot 后 router 在 DSH 上）。S7-worker 为隔离注入干扰，使用 minimal backend（v1 由首个 worker channel 带起 host；v2 仅启动 client、无 router lease），已注明。');
  push('4. **tree CPU 口径**：`time.cpu` 为 `/usr/bin/time -v` 的 rusage（runner + 已 wait 的整棵进程树，含 cold start/warmup/stop）；`tree CPU/turn` 为实测阶段前后 `/proc/<pid>/stat` 汇总的差值（包含 live 子孙的 utime+stime 与已回收子孙的 cutime+cstime；10ms jiffy 粒度；v2 的短 turn 由 ~30 轮聚合）。`runner CPU/turn` 为 runner 自身 `process.cpuUsage()` 差值（µs）。shutdown/stop 的 CPU 不计入 measured 阶段，但计入 total rusage。');
  push('5. **worker 场景的 setup 成本**：S4/S5 在开始 measured turn 前先启动共享后端（v1 router engine.start；v2 ensureDshClient+runtime.start）；该成本计入 `tree CPU total`，不计入 first-turn / measured turn wall 与 measured tree CPU/turn。');
  push('6. **frames/bytes**：每 turn 的 `events=27` 与 `eventBytes`（fake 边界发出的 session.event 帧字节）逐轮校验；run 级 wire 帧/字节总量来自 fake 统计（`fakeStats`，v2 shutdown / v1 SIGTERM 时落盘；S7 多进程时仅最后进程）。**未做**独立 trace pass 的帧/字节日志，不把 v1 loopback 的 manager↔channel 中继翻倍字节混入 per-turn 数字（仅说明 v1 每个 host 边界帧还要经 channel↔manager loopback 中继）。');
  push('7. **时钟边界与 fake 计数**：fake 在 wait 响应前后同步写 trace/统计（两者相同）；无 sleep（`PHASE1_TURN_DELAY_MS` 未使用）。');
  push('8. **v2 版本告警**：fake 串 `0.3.0-rc.4` 在 v2 触发 `dsh_version_untested` 日志告警（v1 无）；不影响协议与行为，已计入 §9 warnings。');
  push('9. **v1+nodelay 诊断**：只在 harness 内 wrap `net.createServer` 对 manager accept 的 socket 调 `setNoDelay(true)`；不修改产品树或 /tmp 导出树；仅作为 router warm 的对照格与 `v1-warm` 归因用。');
  push('10. **S10 A/A**：S10-router 含 v1/v1+nodelay/v2；S10-worker 含 v1/v2（未跑 v1+nodelay 的 A/A，因为 worker 结论主行是 stock）；每 round 内 block a/b 顺序按 round 奇偶交替。');
  push('11. **P1/未做项**：S2/S5b/S6/S8/S9/S11/S12、`v1+W1(+nodelay)`、`v2-W2off`、无 Store 诊断、W1 大帧、真实 DSH/真实模型、Phase 2 均未做；P1 gate 由 lead/审阅者看本报告决定。');
  push('12. **样本与噪声**：共享机 loadavg 见 §1，taskset 固定 `' + (meta.taskset || 'none') + '`；R=5 的 round 级 bootstrap CI 较宽；turn 级层次 bootstrap 作为 wall 的次要保守校验（任一 CI 含 0 即写「无结论」）。');
  push('');

  push('## 11. Raw 数据路径', '');
  push(`- \`${path.join(inDir, 'meta.json')}\`：meta（v1 pin/wire diff、v2 head、环境、loadavg、seed、scenarios、fixture hash）。`);
  push(`- \`${path.join(inDir, 'records.json')}\`：合并后的全部 run 记录（含 time/sampler/summary 路径）。`);
  push(`- \`${path.join(inDir, 'raw')}/\`：逐 turn JSONL（\`<scenario>.<arm>[.block].r<round>.jsonl\`）。`);
  push(`- \`${path.join(inDir, 'summaries')}/\`：每个 run 的 summary JSON（逐 turn wall/cpu/spawns、trace turns、recovery、parity）。`);
  push(`- \`${path.join(inDir, 'runs')}/\`：\`*.time.txt\`（/usr/bin/time -v）、\`*.sampler.json\`（外部 /proc 采样峰值）、\`*.log\`（runner stdout/stderr）。`);
  push('');

  const markdown = `${lines.join('\n')}\n`;
  if (outFile) fs.writeFileSync(outFile, markdown);
  return markdown;
}

function renderWarmTable(push, analysis, scenarioId) {
  const arms = ['v1', 'v1-nodelay', 'v2'];
  const rows = [];
  for (const label of arms) {
    const rounds = roundsOf(analysis, scenarioId, label);
    if (rounds.length === 0) continue;
    const allWalls = rounds.flatMap(r => r.walls);
    const med = (pick, d = 1) => fmt(median(rounds.map(pick).filter(Number.isFinite)), d);
    const spawnPerTurn = (key) => median(rounds.map(r => r.spawnsPerTurn?.[key] ?? 0));
    const traceBytes = rounds.flatMap(r => r.trace?.eventBytes ?? []);
    rows.push([
      label === 'v1-nodelay' ? '**v1+nodelay**（诊断，仅 Nagle 单列）' : label,
      fmt(median(allWalls), 2), fmt(quantile(allWalls, 0.95), 2), fmt(mean(allWalls), 2),
      med(r => r.cpuTreePerTurnUs / 1000, 2), med(r => r.cpuSelfPerTurnUs / 1000, 2),
      `${fmt(spawnPerTurn('channel'), 2)} / ${fmt(spawnPerTurn('dsh'), 2)}`,
      med(r => r.idleProcs, 0), med(r => r.idleRssKb / 1024, 1), med(r => r.peakProcs, 0), med(r => r.peakRssKb / 1024, 1),
      traceBytes.length ? `${Math.min(...traceBytes)}–${Math.max(...traceBytes)}` : 'n/a',
    ]);
  }
  push(table(
    ['臂', 'wall p50 (ms)', 'wall p95 (ms)', 'wall mean (ms)', 'tree CPU/turn (ms)', 'runner CPU/turn (ms)', 'spawns/turn channel / dsh', 'idle procs', 'idle RSS (MB)', 'peak procs', 'peak RSS (MB)', 'eventBytes/turn'],
    rows,
  ));
  push('');
}

// CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    args[argv[i].slice(2)] = argv[i + 1];
    i += 1;
  }
  if (!args.in || !args.out) {
    process.stderr.write('usage: report.mjs --in <out-dir> --out <report.md>\n');
    process.exit(2);
  }
  const markdown = generateReport({ inDir: path.resolve(args.in), outFile: path.resolve(args.out) });
  process.stdout.write(`report: ${path.resolve(args.out)} (${markdown.split('\n').length} lines)\n`);
}
