// 端到端演示编排：编译 -> 两种目标链接 -> 试运行/读回 -> 单位契约核对
// -> 待核组合 -> 调用处传证 -> 重编译不可变 -> 反例（就近按名）-> 追溯。

import { readFile, writeFile } from 'node:fs/promises';
import { sha256 } from './identity.mjs';
import { parse } from './parser.mjs';
import { compile } from './compiler.mjs';
import { link, invoke, traceEntry, MemoryStore } from './linker.mjs';
import { naiveRun } from './naive.mjs';

export async function compileSource(path) {
  const source = await readFile(path, 'utf8');
  return compile(parse(source), sha256(source));
}

/**
 * 构造“换定义后”的同构程序：乙站 metric 的刻度系数改为 *3（仍同名）。
 * 用于证明：已发产物的 instanceId 与回执不变，只有新产物出现新身份。
 */
export function redefineStationB(originalSource) {
  return originalSource.replace('read(x) = x * 2;', 'read(x) = x * 3;');
}

export async function runDemo({ store = new MemoryStore(), sourcePath, write } = {}) {
  const report = { stages: [] };
  const note = (name, data) => { report.stages.push({ stage: name, ...data }); };

  // 1. 编译首版
  const source = await readFile(sourcePath, 'utf8');
  const artifact = compile(parse(source), sha256(source));
  await store.save(artifact);
  note('compile', {
    artifactId: artifact.artifactId,
    catalogFingerprint: artifact.catalogFingerprint,
    instanceCount: Object.keys(artifact.catalog).length,
    entries: artifact.entries.map(e => ({ name: e.name, status: e.status, reasons: e.pendingReasons })),
  });

  // 2. 同名实现身份不同（甲站毫米 vs 乙站刻度）
  const metricInstances = Object.values(artifact.catalog)
    .filter(i => i.name === 'metric' && i.trait === 'Measure');
  note('same-name-different-identity', {
    instances: metricInstances.map(i => ({ scope: i.scope, instanceId: i.instanceId })),
    distinct: new Set(metricInstances.map(i => i.instanceId)).size === metricInstances.length,
  });

  // 3. static 目标：独立站点各装一个专用入口（entryCap=1）
  const linkA = link(artifact, 'static', { entries: ['relabelA'] });
  const linkB = link(artifact, 'static', { entries: ['relabelB'] });
  let staticCapRejected = null;
  try {
    link(artifact, 'static', { entries: ['relabelA', 'relabelB'] });
  } catch (err) {
    staticCapRejected = err.message;
  }
  note('static-targets', {
    stationA: linkA.entries, stationB: linkB.entries,
    secondEntryRejected: staticCapRejected,
  });

  // 4. 试运行并读回：单位与契约核对
  const rcptA = await invoke(store, artifact.artifactId, 'relabelA', { target: 'static' });
  const rcptB = await invoke(store, artifact.artifactId, 'relabelB', { target: 'static' });
  note('trial-run', {
    A: { status: rcptA.status, result: rcptA.result, contractUnit: rcptA.contractUnit, expectOk: rcptA.expectOk },
    B: { status: rcptB.status, result: rcptB.result, contractUnit: rcptB.contractUnit, expectOk: rcptB.expectOk },
  });

  // 5. 公共泛型与泛型套泛型：内部依赖被编译期字典固定
  const viaA = await invoke(store, artifact.artifactId, 'viaCommonA');
  const viaB = await invoke(store, artifact.artifactId, 'viaCommonB');
  const pipe = await invoke(store, artifact.artifactId, 'pipelineA');
  note('shared-generic', {
    viaCommonA: viaA.result, viaCommonB: viaB.result, pipelineA: pipe.result,
    trace: traceEntry(artifact, 'pipelineA').decisions,
  });

  // 6. 缺证据的组合保持 pending，独立调用仍可继续
  const pending = await invoke(store, artifact.artifactId, 'crossNoEvidence');
  const independentAfterPending = await invoke(store, artifact.artifactId, 'relabelA');
  note('pending-and-independent', {
    crossNoEvidence: { status: pending.status, reason: pending.reason },
    independentCallStillWorks: independentAfterPending.status === 'verified',
  });

  // 7. 显式传证：dynamic 目标调用处给见证（这里在源码已绑定，演示另用调用处证据）
  const withWitness = await invoke(store, artifact.artifactId, 'crossWithWitness');
  note('explicit-witness', {
    status: withWitness.status,
    result: withWitness.result,
    witness: withWitness.scopeTrace.decisions.find(d => d.trait === 'SameMeasure'),
  });

  // 8. dynamic 目标在调用处传实现：用限定名把 relabelA 临时重绑到乙站实例（毫米 3 -> 刻度 6）
  const dynamicRebind = await invoke(store, artifact.artifactId, 'relabelA', {
    target: 'dynamic',
    evidence: { 'Measure|Used': { impl: 'stationB.metric' } },
  });
  let staticRejectsEvidence = null;
  try {
    await invoke(store, artifact.artifactId, 'relabelA', {
      target: 'static',
      evidence: { 'Measure|Used': { impl: 'stationB.metric' } },
    });
  } catch (err) {
    staticRejectsEvidence = err.message;
  }
  note('call-site-evidence', {
    dynamic: { status: dynamicRebind.status, result: dynamicRebind.result, evidence: dynamicRebind.evidence },
    staticRejects: staticRejectsEvidence,
  });

  // 9. 重编译：同名实现替换不影响已发产物
  const changedSource = redefineStationB(source);
  const artifact2 = compile(parse(changedSource), sha256(changedSource));
  await store.save(artifact2);
  const rerunOldB = await invoke(store, artifact.artifactId, 'relabelB');
  const rerunNewB = await invoke(store, artifact2.artifactId, 'relabelB');
  note('recompile-immutability', {
    oldArtifact: artifact.artifactId,
    newArtifact: artifact2.artifactId,
    oldReceiptUnchanged: rerunOldB.receiptId === rcptB.receiptId,
    oldBValue: rerunOldB.result.value,
    newBValue: rerunNewB.result.value,
    oldBInstance: rerunOldB.result.instance,
    newBInstance: rerunNewB.result.instance,
  });

  // 10. 反例：按名字就近重选 -> 已确认结果被悄悄改变、内部依赖漂移
  const override = Object.fromEntries(
    Object.values(artifact2.catalog)
      .filter(i => i.trait === 'Measure')
      .map(i => [i.name, i]));
  const drift = naiveRun(artifact, 'relabelB', override);
  note('naive-nearest-by-name', {
    drifted: drift.drifted,
    drift,
    correctValue: rcptB.result.value,
    naiveValue: drift.result.__value,
  });

  // 11. 追溯：从一次结果追出实际作用域与实例
  const trace = traceEntry(artifact, 'viaCommonB');
  note('trace', trace);

  if (write) {
    await write('report.json', report);
    await write('artifact.json', artifact);
  }
  return report;
}

// 允许直接执行：node src/demo.mjs
if (import.meta.url === `file://${process.argv[1]}`) {
  const store = new MemoryStore();
  const report = await runDemo({ store, sourcePath: process.argv[2] || 'fixtures/program2.lang' });
  process.stdout.write(JSON.stringify(report, null, 2));
}
