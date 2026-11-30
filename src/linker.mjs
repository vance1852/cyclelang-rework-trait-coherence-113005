// 链接器、合成调用器与内容寻址产物库。
//
// 两种目标（与 fixtures/records.json 的 targets 对应）：
//   static：只接静态入口，且限制入口数（entryCap=1）；多个产物可分别独立载入
//           到彼此独立的 static 目标，但同一目标不能混入第二个入口。
//   dynamic：允许在调用处传实现（字典参数/见证），也可载入专化产物。
//
// 缺实际证据的组合保持 pending：不执行、不猜解，独立调用不受影响、可继续。

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hashOf, canonJson } from './identity.mjs';
import { runPlan, describeResult } from './runtime.mjs';
import { coherence } from './compiler.mjs';

export const DEFAULT_TARGETS = {
  static: { entryCap: 1, dictionaryArgs: false },
  dynamic: { dictionaryArgs: true },
};

export class LinkError extends Error {}
export class InvokeError extends Error {}

/** 内存版产物库：测试用，不触盘。 */
export class MemoryStore {
  constructor() { this.artifacts = new Map(); this.receipts = new Map(); }
  async save(artifact) {
    this.artifacts.set(artifact.artifactId, artifact);
    return artifact.artifactId;
  }
  async load(id) {
    const a = this.artifacts.get(id);
    if (!a) throw new Error(`产物库中没有 ${id}`);
    return a;
  }
  async has(id) { return this.artifacts.has(id); }
  async list() { return [...this.artifacts.keys()]; }
  async saveReceipt(r) { this.receipts.set(r.receiptId, r); return r.receiptId; }
  async loadReceipt(id) { return this.receipts.get(id); }
  async listReceipts() { return [...this.receipts.values()]; }
}

/** 文件版产物库：build/store 下按内容 id 存放，已发产物天然不可变。 */
export class FileStore {
  constructor(root = 'build/store') {
    this.root = root;
    this.artDir = join(root, 'artifacts');
    this.recDir = join(root, 'receipts');
  }
  async save(artifact) {
    await mkdir(this.artDir, { recursive: true });
    const path = join(this.artDir, `${artifact.artifactId}.json`);
    await writeFile(path, canonJson(artifact));
    return artifact.artifactId;
  }
  async load(id) {
    return JSON.parse(await readFile(join(this.artDir, `${id}.json`), 'utf8'));
  }
  async has(id) {
    try { await this.load(id); return true; } catch { return false; }
  }
  async list() {
    try {
      return (await readdir(this.artDir)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
    } catch { return []; }
  }
  async saveReceipt(r) {
    await mkdir(this.recDir, { recursive: true });
    await writeFile(join(this.recDir, `${r.receiptId}.json`), canonJson(r));
    return r.receiptId;
  }
  async loadReceipt(id) {
    return JSON.parse(await readFile(join(this.recDir, `${id}.json`), 'utf8'));
  }
  async listReceipts() {
    try {
      const files = await readdir(this.recDir);
      return Promise.all(files.filter(f => f.endsWith('.json')).map(f =>
        JSON.parse(readFile(join(this.recDir, f), 'utf8'))));
    } catch { return []; }
  }
}

/**
 * 链接：把产物装载到目标。
 * @param entries 指定装载哪些入口（static 目标通常只装载一个专用入口）。
 */
export function link(artifact, targetName, options = {}) {
  const targets = options.targets || DEFAULT_TARGETS;
  const target = targets[targetName];
  if (!target) throw new LinkError(`未知目标 ${targetName}`);

  const wanted = options.entries || artifact.entries.map(e => e.name);
  const entries = artifact.entries.filter(e => wanted.includes(e.name));
  if (!entries.length) throw new LinkError('链接的入口集合为空');

  if (targetName === 'static') {
    if (entries.length > target.entryCap) {
      throw new LinkError(`static 目标入口上限为 ${target.entryCap}，请求装载 ${entries.length} 个：${wanted.join(', ')}`);
    }
    const blocked = entries.filter(e => e.status !== 'ready');
    if (blocked.length) {
      throw new LinkError(`static 目标只接静态可执行入口，以下条目仍待核：${blocked.map(e => e.name).join(', ')}`);
    }
  }

  return {
    kind: 'link',
    target: targetName,
    targetConfig: target,
    artifactId: artifact.artifactId,
    catalogFingerprint: artifact.catalogFingerprint,
    entries: entries.map(e => ({ name: e.name, status: e.status, unit: e.unit, target: e.target })),
    linkedAt: new Date(0).toISOString().replace('T', ' ').slice(0, 19),
  };
}

// 在计划树中替换字典调用的实例身份（dynamic 调用处传证）
function rebindPlan(node, key, instanceId, implName, scope, unit) {
  if (!node || typeof node !== 'object') return node;
  const copy = Array.isArray(node) ? node.map(c => rebindPlan(c, key, instanceId, implName, scope, unit)) : { ...node };
  if (node.kind === 'dictcall' && `${node.trait}|${node.type}` === key) {
    Object.assign(copy, { instanceId, impl: implName, scope, unit: unit || node.unit });
  }
  for (const k of ['arg', 'node', 'left', 'right', 'object', 'body']) {
    if (copy[k]) copy[k] = rebindPlan(copy[k], key, instanceId, implName, scope, unit);
  }
  for (const k of ['args', 'items']) {
    if (Array.isArray(copy[k])) copy[k] = copy[k].map(c => rebindPlan(c, key, instanceId, implName, scope, unit));
  }
  return copy;
}

/**
 * 合成调用器。
 * @param evidence dynamic 目标在调用处显式传入的实现/见证：
 *   { "Measure|Used": {impl:'ticks'}, "SameMeasure|Used": {witness:'bridgeTicks'} }
 */
export async function invoke(store, artifactId, entryName, options = {}) {
  const artifact = await store.load(artifactId);
  const entry = artifact.entries.find(e => e.name === entryName);
  if (!entry) throw new InvokeError(`产物 ${artifactId} 中没有入口 ${entryName}`);

  const targetName = options.target || entry.target || 'dynamic';
  const target = (options.targets || DEFAULT_TARGETS)[targetName];
  if (!target) throw new InvokeError(`未知目标 ${targetName}`);

  const evidence = options.evidence || {};
  const hasEvidence = Object.keys(evidence).length > 0;
  if (hasEvidence && !target.dictionaryArgs) {
    throw new InvokeError(`目标 ${targetName} 不接受调用处字典参数（只接静态入口）`);
  }

  let plan = entry.plan;
  const evidenceTrail = [];

  // dynamic：调用处传证，重绑计划树并重做相等契约检查
  if (hasEvidence) {
    for (const [key, spec] of Object.entries(evidence)) {
      const [traitName, tId] = key.split('|');
      const baseT = tId.split('.').at(-1);
      const matchType = (i) => i.trait === traitName && (i.type === tId || i.type.split('.').at(-1) === baseT);
      if (spec.impl) {
        // 支持限定名 stationB.metric：同名多实例时按作用域精确消歧
        const qualified = spec.impl.includes('.') ? spec.impl.split('.') : null;
        let inst;
        if (qualified) {
          const [scopeName, implName] = qualified;
          inst = Object.values(artifact.catalog).find(i =>
            i.name === implName && matchType(i) &&
            (i.scope === scopeName || i.scope.endsWith(`/${scopeName}`)));
        } else {
          const matches = Object.values(artifact.catalog).filter(i => i.name === spec.impl && matchType(i));
          if (matches.length > 1) {
            throw new InvokeError(`传入的实现 ${spec.impl} 有歧义，请用限定名（如 stationA.${spec.impl}）`);
          }
          inst = matches[0];
        }
        if (!inst) throw new InvokeError(`传入的实现 ${spec.impl} 不是 ${key} 的实例（无实际证据）`);
        plan = rebindPlan(plan, key, inst.instanceId, inst.name, inst.scope, inst.units?.read);
        evidenceTrail.push({ key, kind: 'impl', instanceId: inst.instanceId, name: inst.name, scope: inst.scope });
      } else if (spec.witness) {
        const wit = Object.values(artifact.catalog).find(i =>
          i.name === spec.witness && i.trait === traitName &&
          i.type.split('.').at(-1) === baseT && i.kind === 'witness');
        if (!wit) throw new InvokeError(`传入的见证 ${spec.witness} 不是 ${key} 的有效见证`);
        // 把该键下的第二个 dictcall 包上 unify
        plan = wrapUnify(plan, key, wit);
        evidenceTrail.push({ key, kind: 'witness', instanceId: wit.instanceId, name: wit.name });
      }
    }
    const verdict = coherence(plan, artifact.catalog);
    if (!verdict.ok) {
      return pendingReceipt(artifact, entry, targetName,
        `调用处证据未满足相等契约：${verdict.bad.trait}<${verdict.bad.type}> 的实例 ${verdict.bad.ids.join(' / ')}`);
    }
  }

  if (entry.status === 'pending') {
    return pendingReceipt(artifact, entry, targetName, entry.pendingReasons.join('；'), evidenceTrail);
  }

  // static 目标执行前再核一次入口上限与静态约束
  if (targetName === 'static' && target.dictionaryArgs === false && hasEvidence) {
    throw new InvokeError('static 目标禁止调用处传证');
  }

  const described = describeResult(runPlan(plan, artifact.catalog));

  // 单位契约：实返回单位必须与入口声明单位一致（经见证换算后的单位也在此核对）
  const contractViolations = checkUnits(described, entry.unit);
  const status = contractViolations.length ? 'contract_violation' : 'verified';

  const receipt = {
    schema: 'local-instance-receipt/1',
    status,
    target: targetName,
    artifact: artifact.artifactId,
    catalogFingerprint: artifact.catalogFingerprint,
    entry: entry.name,
    contractUnit: entry.unit,
    result: described,
    violations: contractViolations,
    expect: entry.expect,
    expectOk: entry.expect ? checkExpect(described, entry.expect) : null,
    evidence: evidenceTrail,
    scopeTrace: traceEntry(artifact, entry.name),
  };
  receipt.receiptId = hashOf(receipt, 20);
  await store.saveReceipt(receipt);
  return receipt;
}

function checkExpect(described, expectNode) {
  // expect 目前支持数值字面量或二元 == 比较
  const expected = expectNode.kind === 'binop' ? expectNode.right.value : expectNode.value;
  const actual = Array.isArray(described) ? described[0]?.value : described.value;
  return actual === expected;
}

function checkUnits(described, contractUnit) {
  const violations = [];
  const walk = (d) => {
    if (Array.isArray(d)) return d.forEach(walk);
    if (d && d.unit && contractUnit && d.unit !== contractUnit) {
      violations.push({ instance: d.instance, returnedUnit: d.unit, contractUnit });
    }
  };
  walk(described);
  return violations;
}

function wrapUnify(plan, key, witness) {
  let wrapped = false;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return n;
    const copy = Array.isArray(n) ? n.map(walk) : { ...n };
    if (Array.isArray(copy.items)) {
      copy.items = copy.items.map((child, idx) => {
        if (idx === 1 && !wrapped && child.kind === 'dictcall' &&
          `${child.trait}|${child.type}` === key) {
          wrapped = true;
          return { kind: 'unify', witness: witness.instanceId, witnessName: witness.name,
            measure: child.instanceId, node: child };
        }
        return walk(child);
      });
    }
    for (const k of ['arg', 'node', 'left', 'right', 'object', 'body']) {
      if (copy[k]) copy[k] = walk(copy[k]);
    }
    if (Array.isArray(copy.args)) copy.args = copy.args.map(walk);
    return copy;
  };
  return walk(plan);
}

function pendingReceipt(artifact, entry, targetName, reason, evidenceTrail = []) {
  const receipt = {
    schema: 'local-instance-receipt/1',
    status: 'pending',
    target: targetName,
    artifact: artifact.artifactId,
    catalogFingerprint: artifact.catalogFingerprint,
    entry: entry.name,
    contractUnit: entry.unit,
    result: null,
    reason,
    evidence: evidenceTrail,
    scopeTrace: traceEntry(artifact, entry.name),
  };
  receipt.receiptId = hashOf(receipt, 20);
  return receipt;
}

/** 从一次入口追出实际选择的作用域与实例：只取该入口相关的审计行。 */
export function traceEntry(artifact, entryName) {
  const rows = artifact.audit.filter(r => r.entry === entryName);
  return {
    artifactId: artifact.artifactId,
    catalogFingerprint: artifact.catalogFingerprint,
    entry: entryName,
    decisions: rows.map(r => ({
      trait: r.trait,
      type: r.type,
      instanceId: r.choice,
      impl: r.impl,
      scope: r.scope,
      origin: r.origin,
      candidates: r.candidates,
    })),
  };
}

/** 便捷：从回执 id 反查完整追溯。 */
export async function traceReceipt(store, receiptId) {
  const receipt = await store.loadReceipt(receiptId);
  if (!receipt) throw new InvokeError(`回执 ${receiptId} 不存在`);
  const artifact = await store.load(receipt.artifact);
  return { receipt, trace: traceEntry(artifact, receipt.entry) };
}
