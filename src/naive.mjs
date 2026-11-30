// 反例模拟器：复现题目描述的错误策略——目标站按名字重新选择实例、
// 按“最近定义”覆盖。它不使用产物里编译期固定的 instanceId，
// 只按 impl 的名字在目标作用域就近匹配，因此：
//   1. 同名实现替换会悄悄改变已发产物的返回值与单位；
//   2. 公共泛型的内部依赖（编译期绑定的字典）会在目标站断开重连到别的语义。
//
// 本模块仅用于对照演示与测试，不是正式工具链的一部分。

import { hashOf } from './identity.mjs';

/**
 * 用“就近 + 按名”策略重新解释一个已编译产物的入口。
 * @param override 重新编译后的目录（含同名替换），key 为 impl 名。
 */
export function naiveRun(artifact, entryName, overrideCatalog = {}) {
  const entry = artifact.entries.find(e => e.name === entryName);
  if (!entry) throw new Error(`入口 ${entryName} 不存在`);

  const catalog = { ...artifact.catalog, ...overrideCatalog };
  const byName = new Map();
  for (const inst of Object.values(catalog)) {
    // 同名直接覆盖：这正是“最近定义胜出”
    byName.set(inst.name, inst);
  }

  const drift = [];
  const evalNode = (node) => {
    if (node.kind === 'num') return node.value;
    if (node.kind === 'typed') return evalNode(node.value);
    if (node.kind === 'binop') {
      const l = evalNode(node.left);
      const r = evalNode(node.right);
      return node.op === '+' ? l + r : node.op === '-' ? l - r : node.op === '*' ? l * r : l / r;
    }
    if (node.kind === 'pair') return node.items.map(evalNode);
    if (node.kind === 'callplan') return evalNode(node.body);
    if (node.kind === 'dictcall') {
      // 关键错误：忽略 node.instanceId，按名字在目标站重选
      const replacement = byName.get(node.impl);
      const chosen = replacement || artifact.catalog[node.instanceId];
      if (replacement && replacement.instanceId !== node.instanceId) {
        drift.push({
          trait: node.trait, type: node.type,
          compiledInstance: node.instanceId, recompiledInstance: replacement.instanceId,
          impl: node.impl, compiledScope: artifact.catalog[node.instanceId]?.scope,
          recompiledScope: replacement.scope,
        });
      }
      const arg = evalNode(node.arg);
      const method = chosen.members.find(m => m.kind === 'method' && m.name === (node.method || 'read'));
      const value = evalNaive(method.body, arg);
      return { __value: value, __unit: node.unit, __instance: chosen.instanceId,
        __impl: chosen.name, __scope: chosen.scope };
    }
    if (node.kind === 'unify') {
      const inner = evalNode(node.node);
      const witness = catalog[node.witness];
      const method = witness.members.find(m => m.kind === 'method' && m.name === 'unify');
      inner.__value = evalNaive(method.body, inner.__value);
      return inner;
    }
    if (node.kind === 'unresolved') return { __pending: true, reason: node.reason };
    throw new Error(`naive 不支持节点 ${node.kind}`);
  };

  const evalNaive = (body, x) => {
    if (body.kind === 'num') return body.value;
    if (body.kind === 'var') return x;
    if (body.kind === 'binop') {
      const l = evalNaive(body.left, x);
      const r = evalNaive(body.right, x);
      return body.op === '+' ? l + r : body.op === '-' ? l - r : body.op === '*' ? l * r : l / r;
    }
    if (body.kind === 'member') return x; // this.field 简化处理
    throw new Error(`naive 方法体不支持 ${body.kind}`);
  };

  const result = evalNode(entry.plan);
  return {
    strategy: 'nearest-by-name',
    entry: entryName,
    result,
    drift,
    drifted: drift.length > 0,
    simulatedReceiptHash: hashOf({ strategy: 'nearest-by-name', entry: entryName, result, drift }, 20),
  };
}
