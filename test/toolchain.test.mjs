// 语言、编译、链接、调用器、待核、重编译不可变、反例的端到端测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sha256 } from '../src/identity.mjs';
import { parse } from '../src/parser.mjs';
import { compile, coherence, collectUnresolved } from '../src/compiler.mjs';
import { MemoryStore, link, invoke, traceEntry, traceReceipt, LinkError, InvokeError } from '../src/linker.mjs';
import { naiveRun } from '../src/naive.mjs';
import { runDemo, redefineStationB } from '../src/demo.mjs';

const SOURCE_PATH = new URL('../fixtures/program2.lang', import.meta.url);

async function build() {
  const source = await readFile(SOURCE_PATH, 'utf8');
  return compile(parse(source), sha256(source));
}

test('词法/语法：解析全部顶层声明且不抛错', async () => {
  const source = await readFile(SOURCE_PATH, 'utf8');
  const ast = parse(source);
  const kinds = ast.decls.map(d => d.kind).sort();
  assert.ok(kinds.includes('trait'));
  assert.ok(kinds.includes('package'));
  assert.ok(ast.decls.filter(d => d.kind === 'site').length === 2);
});

test('同名实现因作用域与方法体不同而得到不同实例身份', async () => {
  const art = await build();
  const metrics = Object.values(art.catalog).filter(i => i.name === 'metric' && i.trait === 'Measure');
  assert.equal(metrics.length, 2);
  assert.notEqual(metrics[0].instanceId, metrics[1].instanceId);
  const scopes = new Set(metrics.map(m => m.scope));
  assert.deepEqual([...scopes].sort(), ['stationA', 'stationB']);
});

test('内容寻址：同一源码重复编译产物 id 与目录指纹稳定', async () => {
  const a = await build();
  const b = await build();
  assert.equal(a.artifactId, b.artifactId);
  assert.equal(a.catalogFingerprint, b.catalogFingerprint);
});

test('两站本地专用入口分别解析到本站实例并通过单位契约', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  const a = await invoke(store, art.artifactId, 'relabelA', { target: 'static' });
  const b = await invoke(store, art.artifactId, 'relabelB', { target: 'static' });
  assert.equal(a.status, 'verified');
  assert.equal(a.result.value, 3);
  assert.equal(a.result.unit, 'Length');
  assert.equal(a.result.scope, 'stationA');
  assert.equal(b.result.value, 6); // 刻度 *2
  assert.equal(b.result.scope, 'stationB');
  assert.notEqual(a.result.instance, b.result.instance);
  assert.equal(a.expectOk, true);
  assert.equal(b.expectOk, true);
});

test('static 目标限制入口数为 1，且拒绝待核入口', async () => {
  const art = await build();
  assert.throws(() => link(art, 'static', { entries: ['relabelA', 'relabelB'] }), LinkError);
  assert.throws(() => link(art, 'static', { entries: ['crossNoEvidence'] }), /待核/);
  // 两个独立 static 目标可以各装一个
  assert.doesNotThrow(() => link(art, 'static', { entries: ['relabelA'] }));
  assert.doesNotThrow(() => link(art, 'static', { entries: ['relabelB'] }));
});

test('static 目标拒绝调用处传实现，dynamic 目标接受', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  await assert.rejects(
    invoke(store, art.artifactId, 'relabelA', {
      target: 'static', evidence: { 'Measure|Used': { impl: 'stationB.metric' } } }),
    InvokeError);
  const ok = await invoke(store, art.artifactId, 'relabelA', {
    target: 'dynamic', evidence: { 'Measure|Used': { impl: 'stationB.metric' } } });
  assert.equal(ok.status, 'verified');
  assert.equal(ok.evidence[0].kind, 'impl');
  // 重绑到乙站刻度实现：3 -> 6
  assert.equal(ok.result.value, 6);
  assert.equal(ok.result.scope, 'stationB');
});

test('调用处传裸名在多实例时报歧义，要求限定名', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  await assert.rejects(
    invoke(store, art.artifactId, 'relabelA', {
      target: 'dynamic', evidence: { 'Measure|Used': { impl: 'metric' } } }),
    /歧义/);
});

test('调用处传不存在的实现报错；待核入口在 dynamic 上仍回 pending 回执而非抛错', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  await assert.rejects(
    invoke(store, art.artifactId, 'relabelA', {
      target: 'dynamic', evidence: { 'Measure|Used': { impl: 'stationB.ghost' } } }),
    /无实际证据/);
  const pending = await invoke(store, art.artifactId, 'crossNoEvidence', { target: 'dynamic' });
  assert.equal(pending.status, 'pending');
});

test('缺实际证据的跨站组合保持 pending，且不影响独立调用继续', async () => {
  const art = await build();
  const entry = art.entries.find(e => e.name === 'crossNoEvidence');
  assert.equal(entry.status, 'pending');
  assert.match(entry.pendingReasons[0], /SameMeasure/);
  const store = new MemoryStore();
  await store.save(art);
  const receipt = await invoke(store, art.artifactId, 'crossNoEvidence');
  assert.equal(receipt.status, 'pending');
  assert.equal(receipt.result, null);
  // 独立调用仍可执行
  const independent = await invoke(store, art.artifactId, 'relabelA');
  assert.equal(independent.status, 'verified');
});

test('显式见证让跨站组合满足相等契约，并把刻度换算回毫米', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  const r = await invoke(store, art.artifactId, 'crossWithWitness');
  assert.equal(r.status, 'verified');
  assert.deepEqual(r.result.map(x => x.value), [3, 3]); // 6 / 2 = 3
  assert.equal(r.result[1].witness, art.entries.find(e => e.name === 'crossWithWitness')
    .plan.items[1].witness);
  // 两端单位都是 Length
  assert.ok(r.result.every(x => x.unit === 'Length'));
});

test('相等契约：计划树内同能力同类型出现两个实例且无见证即冲突', async () => {
  const art = await build();
  const bad = {
    kind: 'pair',
    items: [
      { kind: 'dictcall', trait: 'Measure', type: 'Used', instanceId: 'i1' },
      { kind: 'dictcall', trait: 'Measure', type: 'Used', instanceId: 'i2' },
    ],
  };
  assert.equal(coherence(bad, art.catalog).ok, false);
  const good = {
    kind: 'pair',
    items: [
      { kind: 'dictcall', trait: 'Measure', type: 'Used', instanceId: 'i1' },
      { kind: 'dictcall', trait: 'Measure', type: 'Used', instanceId: 'i1' },
    ],
  };
  assert.equal(coherence(good, art.catalog).ok, true);
});

test('重编译同名实现替换后，已发产物的实例与回执不变，新产物得到新身份', async () => {
  const source = await readFile(SOURCE_PATH, 'utf8');
  const old = compile(parse(source), sha256(source));
  const store = new MemoryStore();
  await store.save(old);
  const oldReceipt = await invoke(store, old.artifactId, 'relabelB');

  const changed = redefineStationB(source); // 乙站 *2 -> *3
  const next = compile(parse(changed), sha256(changed));
  await store.save(next);
  assert.notEqual(old.artifactId, next.artifactId);

  const rerunOld = await invoke(store, old.artifactId, 'relabelB');
  const runNew = await invoke(store, next.artifactId, 'relabelB');
  assert.equal(rerunOld.receiptId, oldReceipt.receiptId); // 旧回执幂等
  assert.equal(rerunOld.result.value, 6);
  assert.equal(runNew.result.value, 9);
  assert.notEqual(rerunOld.result.instance, runNew.result.instance);
});

test('反例：按名字就近重选会让已确认结果漂移，而正式产物不会', async () => {
  const source = await readFile(SOURCE_PATH, 'utf8');
  const old = compile(parse(source), sha256(source));
  const changed = redefineStationB(source);
  const next = compile(parse(changed), sha256(changed));
  const override = Object.fromEntries(
    Object.values(next.catalog).filter(i => i.trait === 'Measure').map(i => [i.name, i]));
  const drift = naiveRun(old, 'relabelB', override);
  assert.equal(drift.drifted, true);
  assert.equal(drift.result.__value, 9); // 被错误重选后悄悄变成 9
  // 正式工具链下旧产物仍是 6
  const store = new MemoryStore();
  await store.save(old);
  const correct = await invoke(store, old.artifactId, 'relabelB');
  assert.equal(correct.result.value, 6);
});

test('追溯：从一次入口结果追出实际选择的作用域、实例与选择依据', async () => {
  const art = await build();
  const trace = traceEntry(art, 'viaCommonB');
  assert.equal(trace.entry, 'viaCommonB');
  const decision = trace.decisions.find(d => d.trait === 'Measure');
  assert.equal(decision.scope, 'stationB');
  assert.equal(decision.impl, 'metric');
  assert.ok(decision.instanceId.length >= 8);
});

test('回执可反查完整追溯链', async () => {
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  const receipt = await invoke(store, art.artifactId, 'relabelA', { target: 'static' });
  const back = await traceReceipt(store, receipt.receiptId);
  assert.equal(back.receipt.receiptId, receipt.receiptId);
  assert.equal(back.trace.entry, 'relabelA');
});

test('待核节点收集与单位违约判定', async () => {
  const unresolved = { kind: 'unresolved', reason: 'x' };
  assert.equal(collectUnresolved({ kind: 'pair', items: [unresolved] }).length, 1);
  const art = await build();
  const store = new MemoryStore();
  await store.save(art);
  // 声明单位 Length，计划返回单位也是 Length -> 无违约；构造违约由内部一致性保证
  const r = await invoke(store, art.artifactId, 'relabelA');
  assert.equal(r.violations.length, 0);
});

test('演示编排的全部阶段都符合预期', async () => {
  const store = new MemoryStore();
  const report = await runDemo({ store, sourcePath: new URL('../fixtures/program2.lang', import.meta.url).pathname });
  const byName = Object.fromEntries(report.stages.map(s => [s.stage, s]));
  assert.equal(byName['same-name-different-identity'].distinct, true);
  assert.equal(byName['pending-and-independent'].independentCallStillWorks, true);
  assert.equal(byName['recompile-immutability'].oldReceiptUnchanged, true);
  assert.equal(byName['naive-nearest-by-name'].drifted, true);
  assert.match(byName['static-targets'].secondEntryRejected, /入口上限/);
});
