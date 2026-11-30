// 运行时：解释编译产物里的计划树。
// 计划树是纯数据（不可变产物的一部分），解释器只依赖产物自带的实例目录，
// 不做任何按名字的环境查找——因此重新编译、改名都不会影响已发产物的执行。

function evalLiteral(node) {
  switch (node.kind) {
    case 'num': return node.value;
    case 'str': return node.value;
    case 'typed': return evalLiteral(node.value);
    case 'array': return node.items.map(evalLiteral);
    case 'var': return node.name;
    default: return undefined;
  }
}

// 在实例上取字段值
function fieldOf(inst, name) {
  const field = inst.members.find(m => m.kind === 'field' && m.name === name);
  return field ? evalLiteral(field.value) : undefined;
}

// 在实例上调用方法
function callMethod(inst, methodName, args, catalog) {
  const method = inst.members.find(m => m.kind === 'method' && m.name === methodName);
  if (!method) throw new Error(`实例 ${inst.name} 没有方法 ${methodName}`);
  const env = new Map();
  method.params.forEach((p, i) => env.set(p, args[i]));
  const value = evalNode(method.body, {
    catalog, env, instanceEnv: new Map([['this', inst]]),
  });
  return value;
}

function evalNode(node, ctx) {
  const { catalog, env } = ctx;

  switch (node.kind) {
    case 'num': return node.value;
    case 'str': return node.value;
    case 'typed': return evalNode(node.value, ctx);
    case 'array': return node.items.map(i => evalNode(i, ctx));
    case 'var':
      if (!env.has(node.name)) throw new Error(`未绑定的变量 ${node.name}`);
      return env.get(node.name);
    case 'field': {
      // 目前仅支持 this.<字段> 形式的实例内字段读取
      const obj = evalNode(node.object, ctx);
      if (obj && typeof obj === 'object' && Object.hasOwn(obj, node.name)) return obj[node.name];
      throw new Error(`不支持的字段访问 ${node.name}`);
    }
    case 'binop': {
      const l = evalNode(node.left, ctx);
      const r = evalNode(node.right, ctx);
      switch (node.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return l / r;
        default: throw new Error(`未知运算符 ${node.op}`);
      }
    }
    case 'pair': return node.items.map(i => evalNode(i, ctx));
    case 'callplan':
      return evalNode(node.body, ctx);
    case 'dictcall': {
      const inst = catalog[node.instanceId];
      if (!inst) throw new Error(`产物中找不到实例 ${node.instanceId}（实例身份已失效）`);
      const arg = evalNode(node.arg, ctx);
      const methodName = node.method || inferMethodName(inst, node.trait, catalog);
      const value = callMethod(inst, methodName, [arg], catalog);
      return { __value: value, __unit: node.unit, __instance: node.instanceId,
        __impl: node.impl, __scope: inst.scope };
    }
    case 'unify': {
      const inner = evalNode(node.node, ctx);
      const witness = catalog[node.witness];
      const converted = callMethod(witness, 'unify', [inner.__value], catalog);
      // 换算后的单位取自见证方法的声明返回类型
      const sigUnit = witness.units.unify;
      return { __value: converted, __unit: sigUnit,
        __instance: inner.__instance, __impl: inner.__impl, __scope: inner.__scope,
        __witness: node.witness, __witnessName: node.witnessName };
    }
    case 'unresolved':
      throw new Error('待核条目不能执行：' + node.reason);
    default:
      throw new Error(`运行时不支持的计划节点 ${node.kind}`);
  }
}

function inferMethodName(inst, traitName, catalog) {
  // 字典调用的方法名就是该能力的首个方法；从计划节点无法直接拿到时按能力查
  void catalog;
  if (traitName === 'Measure') return 'read';
  return 'apply';
}

/** 执行一个 ready 条目的计划，返回带单位标注的值。 */
export function runPlan(plan, catalog) {
  return evalNode(plan, { catalog, env: new Map() });
}

/** 把运行结果压平为可审计结构。 */
export function describeResult(result) {
  if (result && typeof result === 'object' && Object.hasOwn(result, '__value')) {
    return {
      value: result.__value,
      unit: result.__unit,
      instance: result.__instance,
      impl: result.__impl,
      scope: result.__scope,
      witness: result.__witness || null,
    };
  }
  if (Array.isArray(result)) return result.map(describeResult);
  return { value: result, unit: null, instance: null, impl: null, scope: null };
}
