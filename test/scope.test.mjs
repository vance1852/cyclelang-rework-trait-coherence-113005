// 局部导入的可见性隔离，以及公共泛型内部依赖在嵌套调用中不被断开。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sha256 } from '../src/identity.mjs';
import { parse } from '../src/parser.mjs';
import { compile } from '../src/compiler.mjs';
import { MemoryStore, invoke } from '../src/linker.mjs';

const PATH = new URL('../fixtures/program3.lang', import.meta.url);

async function compileVariant(transform = (s) => s) {
  const source = transform(await readFile(PATH, 'utf8'));
  return compile(parse(source), sha256(source));
}

test('局部导入：未导入站点的实例不可见，引用它的入口保持待核', async () => {
  const art = await compileVariant((s) => s.replace(
    'entry nestedA<Used>(common.pipeline(stationA.Used(5))) -> Length expect 5;',
    'entry nestedA<Used>(common.pipeline(stationA.Used(5))) -> Length expect 5;\n' +
    '  entry tryB<Used>(common.relabel(stationB.Used(7))) -> Length;'));
  const tryB = art.entries.find(e => e.name === 'tryB');
  assert.equal(tryB.status, 'pending');
  assert.match(tryB.pendingReasons[0], /未被局部导入/);
  // 已导入站点的入口不受影响
  assert.equal(art.entries.find(e => e.name === 'localOnlyA').status, 'ready');
});

test('公共泛型内部依赖：嵌套 pipeline->relabel->read 绑定到同一实例', async () => {
  const art = await compileVariant();
  const nested = art.entries.find(e => e.name === 'nestedA');
  assert.equal(nested.status, 'ready');
  // 计划树里唯一的 dictcall 必须是 stationA 的实例
  const ids = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.kind === 'dictcall') ids.add(n.instanceId);
    for (const k of ['body', 'arg']) if (n[k]) walk(n[k]);
    if (Array.isArray(n.args)) n.args.forEach(walk);
  };
  walk(nested.plan);
  assert.equal(ids.size, 1);
  const inst = art.catalog[[...ids][0]];
  assert.equal(inst.scope, 'stationA');

  const store = new MemoryStore();
  await store.save(art);
  const r = await invoke(store, art.artifactId, 'nestedA');
  assert.equal(r.result.value, 5);
  assert.equal(r.result.scope, 'stationA');
});

test('唯一可见候选可自动成立，无需显式绑定（局部导入天然消歧）', async () => {
  const art = await compileVariant();
  const local = art.entries.find(e => e.name === 'localOnlyA');
  assert.equal(local.status, 'ready');
  const store = new MemoryStore();
  await store.save(art);
  const r = await invoke(store, art.artifactId, 'localOnlyA');
  assert.equal(r.status, 'verified');
  assert.equal(r.result.value, 5);
});
