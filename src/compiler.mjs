// 编译器：把 AST 编译成内容寻址、不可变的产物（artifact）。
//
// 设计要点（对应题目约束）：
// - 每个实例的身份由「能力+类型+作用域+成员体」的内容哈希确定，
//   同名不同语义（metric/ticks）必然得到不同 instanceId。
// - 不设全局唯一实例禁令：两个站点可各自持有 Measure<Used> 的实例。
// - 不按“最近定义”隐式重选：解析只允许 唯一可见候选 或 显式绑定；
//   多候选即判歧义，缺证据则条目保持 pending，绝不替调用方猜一个。
// - 公共泛型内部依赖在单子化时按编译期字典固定下来并写入审计，
//   目标站后续改名/换定义不会影响已发产物。
// - SameMeasure<T> 的相等契约：两个 read 落到同一语义实例（派生自反
//   见证），或由显式见证（带 unify 换算）桥接；否则 pending。

import { hashOf } from './identity.mjs';

export class CompileError extends Error {
  constructor(message, at) {
    super(at ? `${message} (${at.line}:${at.col})` : message);
    this.name = 'CompileError';
  }
}

const SAME = 'SameMeasure';
const MEASURE = 'Measure';

export function compile(ast, sourceHash) {
  const audit = [];
  const root = { id: 'root', kind: 'root', name: 'root', parent: null, imports: new Set(), path: 'root' };
  const scopes = [root];

  // ---- 1. 作用域树 ----
  function buildScope(decl, parent) {
    const scope = {
      id: `scope:${decl.kind}/${decl.name}`, kind: decl.kind, name: decl.name,
      parent: parent.id, imports: new Set(),
      path: parent.path === 'root' ? decl.name : `${parent.path}/${decl.name}`,
    };
    scopes.push(scope);
    for (const d of decl.decls) {
      if (d.kind === 'import') scope.imports.add(d.parts[0]);
      if (d.kind === 'site' || d.kind === 'package') buildScope(d, scope);
    }
  }
  for (const decl of ast.decls) {
    if (decl.kind === 'import') root.imports.add(decl.parts[0]);
    if (decl.kind === 'site' || decl.kind === 'package') buildScope(decl, root);
  }

  const scopeById = new Map(scopes.map(s => [s.id, s]));
  const findScope = (name) => {
    for (const s of scopes) if (s.name === name && s.id !== root.id) return s;
    return null;
  };

  // ---- 2. trait 注册表 ----
  const traits = new Map();
  function registerTraits(decls) {
    for (const d of decls) {
      if (d.kind === 'trait') {
        if (traits.has(d.name)) throw new CompileError(`能力 ${d.name} 重复声明`, d.at);
        traits.set(d.name, d);
      }
      if (d.kind === 'site' || d.kind === 'package') registerTraits(d.decls);
    }
  }
  registerTraits(ast.decls);

  const typeId = (t) => {
    const base = t.args.length ? `${t.name}<${t.args.map(typeId).join(',')}>` : t.name;
    return t.qualifiers?.length ? `${t.qualifiers.join('.')}.${base}` : base;
  };
  // 取出限定类型的作用域名，如 stationA.Used -> stationA
  const qualifierScope = (tId) => {
    const q = String(tId).split('.');
    return q.length > 1 ? q.slice(0, -1).join('.') : null;
  };
  // 字典键只按基类型收敛：stationA.Used 与 Used 视为同一类型参数 T，
  // 限定作用域的差异体现在所选实例的 instanceId/scope 上。
  const baseType = (tId) => String(tId).split('.').at(-1);
  function normTrait(ref) {
    const trait = traits.get(ref.name);
    if (!trait) throw new CompileError(`未知能力 ${ref.name}`, ref.at);
    let arg = ref.arg;
    if (!arg) {
      if (trait.params.length !== 1) throw new CompileError(`能力 ${ref.name} 的类型参数不可省略`, ref.at);
      arg = { kind: 'type', name: trait.params[0], args: [] };
    }
    return { trait, arg };
  }

  // ---- 3. 实例目录（两阶段：先登记普通 impl，再后处理见证 impl）----
  const instIndex = new Map(); // trait|type|name -> id
  const instances = {};
  const witnessStubs = [];

  function methodUnits(traitName) {
    const trait = traits.get(traitName);
    const units = {};
    for (const sig of trait.methods) units[sig.name] = sig.ret.name;
    return units;
  }

  function collectImpls(decls, scope) {
    for (const d of decls) {
      if (d.kind === 'impl') {
        const { trait, arg } = normTrait(d.trait);
        const tId = typeId(arg);
        // 索引键含作用域：不同站点允许同名同类型实例（不做全局唯一禁令）
        const key = `${scope.id}|${trait.name}|${tId}|${d.name}`;
        if (instIndex.has(key)) throw new CompileError(`作用域 ${scope.path} 内实例 ${d.name} 重复`, d.at);
        const memberDigest = d.members.map(m =>
          m.kind === 'field'
            ? { kind: 'field', name: m.name, value: m.value }
            : { kind: 'method', name: m.name, params: m.params, body: m.body });
        const id = hashOf({ trait: trait.name, type: tId, impl: d.name, scope: scope.path, members: memberDigest });
        instIndex.set(key, id);
        if (trait.name === SAME) witnessStubs.push({ id, ast: d, scope, type: tId });
        instances[id] = {
          instanceId: id, name: d.name, trait: trait.name, type: tId,
          scope: scope.path, kind: 'impl', units: methodUnits(trait.name),
          members: memberDigest,
        };
      }
      if (d.kind === 'site' || d.kind === 'package') {
        collectImpls(d.decls, scopeById.get(`scope:${d.kind}/${d.name}`));
      }
    }
  }
  collectImpls(ast.decls, root);

  // 常量字面量求值（用于见证的 measures/单位声明）
  function literal(node) {
    if (node.kind === 'num' || node.kind === 'str') return node.value;
    if (node.kind === 'array') return node.items.map(literal);
    if (node.kind === 'var') return node.name; // 裸标识符当作单位/实例名字面量
    if (node.kind === 'member') {
      const parts = [];
      let cur = node;
      while (cur.kind === 'member') { parts.unshift(cur.name); cur = cur.object; }
      parts.unshift(cur.name);
      return parts.join('.'); // 限定实例名 stationA.metric
    }
    throw new CompileError(`该位置只允许字面量，得到 ${node.kind}`, node.at);
  }

  // 后处理 SameMeasure 见证：把 measures 字段（实例名数组）解析成具体 instanceId
  for (const stub of witnessStubs) {
    const inst = instances[stub.id];
    const measuresField = inst.members.find(m => m.kind === 'field' && m.name === 'measures');
    if (!measuresField) throw new CompileError(`见证 ${inst.name} 必须声明 measures 字段`, stub.ast.at);
    const names = literal(measuresField.value);
    if (!Array.isArray(names) || names.length !== 2) {
      throw new CompileError(`见证 ${inst.name} 的 measures 必须是两个实例名`, stub.ast.at);
    }
    const measureIds = names.map((n) => {
      const find = (scopePath) => Object.values(instances).find(i =>
        i.trait === MEASURE && baseType(i.type) === baseType(stub.type) &&
        i.name === n.split('.').at(-1) &&
        (scopePath ? i.scope === scopePath : true));
      let hit;
      if (n.includes('.')) {
        const scopeName = n.split('.')[0];
        const sc = findScope(scopeName);
        if (!sc) throw new CompileError(`见证 ${inst.name} 引用的作用域 ${scopeName} 不存在`, stub.ast.at);
        hit = find(sc.path);
      } else {
        hit = find(stub.scope.path) || find(null);
      }
      if (!hit) throw new CompileError(`见证 ${inst.name} 引用的 ${MEASURE} 实例 ${n} 不存在`, stub.ast.at);
      return hit.instanceId;
    });
    const unifyMethod = inst.members.find(m => m.kind === 'method' && m.name === 'unify');
    if (!unifyMethod) throw new CompileError(`见证 ${inst.name} 必须实现 unify 换算方法`, stub.ast.at);
    inst.kind = 'witness';
    inst.measures = measureIds;
  }

  // ---- 4. 可见性 ----
  function scopeVisible(candidateScopeId, fromScopeId) {
    if (candidateScopeId === root.id) return true;
    const candidate = scopeById.get(candidateScopeId);
    let s = scopeById.get(fromScopeId);
    while (s) {
      if (s.imports.has(candidate.name)) return true;
      s = s.parent ? scopeById.get(s.parent) : null;
    }
    return false;
  }
  function visibleImpls(traitName, tId, fromScopeId) {
    const out = [];
    const wantBase = baseType(tId);
    for (const inst of Object.values(instances)) {
      if (inst.trait !== traitName || baseType(inst.type) !== wantBase) continue;
      const scopeName = inst.scope.split('/').at(-1);
      const candidateScope = inst.scope === 'root' ? root.id : findScope(scopeName)?.id;
      if (candidateScope && scopeVisible(candidateScope, fromScopeId)) {
        out.push({ id: inst.instanceId, scope: inst.scope, name: inst.name });
      }
    }
    return out;
  }

  // ---- 5. 函数表 ----
  const fns = new Map();
  function collectFns(decls, scope) {
    for (const d of decls) {
      if (d.kind === 'fn') fns.set(`${scope.path}/${d.name}`, { fn: d, scope: scope.id });
      if (d.kind === 'site' || d.kind === 'package') {
        collectFns(d.decls, scopeById.get(`scope:${d.kind}/${d.name}`));
      }
    }
  }
  collectFns(ast.decls, root);

  function lookupFn(name, fromScopeId) {
    let s = scopeById.get(fromScopeId);
    while (s) {
      const hit = fns.get(`${s.path}/${name}`);
      if (hit) return hit;
      s = s.parent ? scopeById.get(s.parent) : null;
    }
    return null;
  }
  function lookupFnInScope(scopeName, fnName, fromScopeId) {
    const target = findScope(scopeName);
    if (!target) return null;
    if (!scopeVisible(target.id, fromScopeId)) {
      throw new CompileError(`作用域 ${scopeName} 未被 ${scopeById.get(fromScopeId).path} 局部导入`);
    }
    return fns.get(`${target.path}/${fnName}`) || null;
  }
  const isScopeName = (name) => scopes.some(s => s.name === name && s.id !== root.id);

  function record(rec) { audit.push(rec); }
  const dictKey = (traitName, tId) => `${traitName}|${baseType(tId)}`;
  const dictGet = (dict, traitName, tId) =>
    dict.get(`${traitName}|${tId}`) || dict.get(dictKey(traitName, tId)) || null;
  const dictSet = (dict, traitName, tId, entry) => dict.set(dictKey(traitName, tId), entry);

  function resolveTrait(traitName, tId, fromScopeId, entryName, dict, preferredScope = null) {
    const inherited = dictGet(dict, traitName, tId);
    if (inherited) {
      record({ entry: entryName, trait: traitName, type: tId, choice: inherited.instanceId,
        impl: inherited.name, origin: 'inherited', scope: inherited.scope, candidates: [inherited.instanceId] });
      return inherited;
    }
    const allVisible = visibleImpls(traitName, tId, fromScopeId);
    let candidates = allVisible;
    // 实参带限定作用域时，只在“已可见”候选里按作用域收窄；
    // 偏好不能让未导入（不可见）的实例变得可见。
    if (preferredScope) {
      const narrowed = allVisible.filter(c =>
        c.scope === preferredScope || c.scope.endsWith(`/${preferredScope}`));
      if (narrowed.length === 0) {
        return { unresolved: true,
          reason: `作用域 ${preferredScope} 的 ${traitName}<${baseType(tId)}> 实现未被局部导入，不可见` };
      }
      candidates = narrowed;
    }
    if (candidates.length === 1) {
      const only = candidates[0];
      const entry = { instanceId: only.id, name: only.name,
        origin: preferredScope ? 'qualified-arg' : 'unique', scope: only.scope };
      record({ entry: entryName, trait: traitName, type: tId, choice: only.id,
        impl: only.name, origin: entry.origin, scope: only.scope,
        candidates: allVisible.map(c => c.id) });
      return entry;
    }
    if (candidates.length === 0) {
      return { unresolved: true, reason: `缺少 ${traitName}<${tId}> 的可见实现（需要显式 with 绑定或局部导入）` };
    }
    return {
      unresolved: true,
      reason: `${traitName}<${tId}> 存在 ${candidates.length} 个同类型候选 [${candidates.map(c => `${c.scope}/${c.name}`).join(', ')}]，禁止按名字或就近隐式选择`,
    };
  }

  // ---- 6. 类型推断（显式上下文，无全局可变状态）----
  function inferType(node, ctx) {
    const { subst, scope } = ctx;
    switch (node.kind) {
      case 'num': return 'Num';
      case 'str': return 'Str';
      case 'array': return 'Array';
      case 'var': {
        if (subst[node.name]) return subst[node.name];
        // 函数形参：取其声明类型并按当前替换解析
        const param = ctx.fnNode?.params.find(p => p.name === node.name);
        if (param) return subst[param.type.name] || param.type.name;
        return node.name;
      }
      case 'typed': return typeId(node.type);
      case 'member':
        // 限定类型值 stationA.Used：推断为限定类型 id
        if (node.object.kind === 'var' && isScopeName(node.object.name)) {
          return `${node.object.name}.${node.name}`;
        }
        return inferType(node.object, ctx);
      case 'binop': return 'Num';
      case 'call': {
        if (node.callee.kind === 'var' && node.callee.name === 'pair') return 'Pair';
        const name = simpleName(node.callee);
        if (name) {
          const fnHit = resolveFnByName(node.callee, name, scope);
          if (fnHit) return inferReturnType(fnHit.fn);
          const traitHit = [...traits.values()].find(t => t.methods.some(m => m.name === name));
          if (traitHit) return traitHit.methods.find(m => m.name === name).ret.name;
        }
        return 'Unknown';
      }
      default: return 'Unknown';
    }
  }
  const simpleName = (callee) =>
    callee.kind === 'var' ? callee.name : callee.kind === 'member' ? callee.name : null;
  function resolveFnByName(callee, name, scopeId) {
    if (callee.kind === 'member' && callee.object.kind === 'var' && isScopeName(callee.object.name)) {
      return lookupFnInScope(callee.object.name, name, scopeId);
    }
    return lookupFn(name, scopeId);
  }
  function inferReturnType(fn) {
    if (fn.name === 'compare') return 'Pair';
    if (fn.constraints.some(c => c.name === MEASURE)) return traits.get(MEASURE).methods[0].ret.name;
    return 'Unknown';
  }

  // ---- 7. 单子化与表达式编译 ----
  function compileExpr(node, ctx) {
    switch (node.kind) {
      case 'num': return { kind: 'num', value: node.value, type: 'Num' };
      case 'str': return { kind: 'str', value: node.value, type: 'Str' };
      case 'array': return { kind: 'array', items: node.items.map(i => compileExpr(i, ctx)), type: 'Array' };
      case 'var':
        // 函数体里引用形参：直接复用已按外层上下文编译好的实参计划，
        // 保证 read(x) 与调用处解析到的实例身份严格一致。
        if (ctx.argPlans?.has(node.name)) return ctx.argPlans.get(node.name);
        return { kind: 'var', name: node.name, type: ctx.subst[node.name] || node.name };
      case 'typed': {
        const inner = compileExpr(node.value, ctx);
        return { ...inner, type: typeId(node.type) };
      }
      case 'member': {
        if (node.object.kind === 'var' && isScopeName(node.object.name)) {
          return { kind: 'scopeRef', scope: node.object.name, name: node.name };
        }
        return { kind: 'field', object: compileExpr(node.object, ctx), name: node.name,
          type: inferType(node.object, ctx) };
      }
      case 'binop':
        return { kind: 'binop', op: node.op,
          left: compileExpr(node.left, ctx), right: compileExpr(node.right, ctx), type: 'Num' };
      case 'call':
        return compileCall(node, ctx);
      default:
        throw new CompileError(`不支持的表达式 ${node.kind}`);
    }
  }

  function activeConstraint(traitName, tId, ctx) {
    if (dictGet(ctx.dict, traitName, tId)) return true;
    const fnNode = ctx.fnNode;
    if (fnNode) {
      return fnNode.constraints.some((c) => {
        if (c.name !== traitName) return false;
        const { arg } = normTrait(c);
        const resolved = baseType(ctx.subst[arg.name] || arg.name);
        return resolved === baseType(tId);
      });
    }
    return false;
  }

  function compileCall(node, ctx) {
    const { subst, dict, scope, entryName, explicit } = ctx;
    const callee = node.callee;

    if (callee.kind === 'var' && callee.name === 'pair') {
      return { kind: 'pair', items: node.args.map(a => compileExpr(a, ctx)), type: 'Pair' };
    }

    // 限定调用 A.fn(...) / A.read(...)
    if (callee.kind === 'member' && callee.object.kind === 'var' && isScopeName(callee.object.name)) {
      const scopeName = callee.object.name;
      const memberName = callee.name;
      const fnHit = lookupFnInScope(scopeName, memberName, scope);
      if (fnHit) return monoFn(fnHit, node.args, ctx);
      const traitHit = [...traits.values()].find(t => t.methods.some(m => m.name === memberName));
      if (traitHit) {
        const sig = traitHit.methods.find(m => m.name === memberName);
        const tId = inferType(node.args[0], ctx);
        const targetScope = findScope(scopeName);
        const inst = Object.values(instances).find(i =>
          i.scope === targetScope.id && i.trait === traitHit.name &&
          (i.type === tId || tId.endsWith(`.${i.type}`) || i.type.endsWith(`.${tId}`)));
        if (!inst) return { kind: 'unresolved', reason: `作用域 ${scopeName} 内没有 ${traitHit.name}<${tId}> 的实现` };
        record({ entry: entryName, trait: traitHit.name, type: tId, choice: inst.instanceId,
          impl: inst.name, origin: 'qualified', scope: inst.scope, candidates: [inst.instanceId] });
        return { kind: 'dictcall', trait: traitHit.name, method: memberName, type: tId,
          instanceId: inst.instanceId, impl: inst.name, unit: sig.ret.name,
          arg: compileExpr(node.args[0], ctx) };
      }
      throw new CompileError(`作用域 ${scopeName} 内找不到 ${memberName}`);
    }

    const name = simpleName(callee);
    if (name) {
      const fnHit = lookupFn(name, scope);
      if (fnHit) return monoFn(fnHit, node.args, ctx);
    }

    // 字典方法 read(x)
    if (name) {
      const traitHit = [...traits.values()].find(t => t.methods.some(m => m.name === name));
      if (traitHit) {
        const sig = traitHit.methods.find(m => m.name === name);
        const tId = inferType(node.args[0], ctx);
        if (!activeConstraint(traitHit.name, tId, ctx)) {
          throw new CompileError(`调用字典方法 ${name} 缺少能力约束 ${traitHit.name}<${tId}>`);
        }
        const key = dictKey(traitHit.name, tId);
        let bound = explicit?.has(key) ? explicit.get(key) : dictGet(dict, traitHit.name, tId);
        if (!bound) {
          const resolved = resolveTrait(traitHit.name, tId, scope, entryName, dict);
          if (resolved.unresolved) return { kind: 'unresolved', reason: resolved.reason };
          bound = resolved;
        }
        if (bound.unresolved) return { kind: 'unresolved', reason: bound.reason };
        return { kind: 'dictcall', trait: traitHit.name, method: name, type: tId,
          instanceId: bound.instanceId, impl: bound.name, unit: sig.ret.name,
          arg: compileExpr(node.args[0], ctx) };
      }
    }
    throw new CompileError(`无法解析调用 ${name || '(复合表达式)'}`);
  }

  function buildSubst(fnHit, argNodes, ctx) {
    const fn = fnHit.fn;
    if (argNodes.length !== fn.params.length) {
      throw new CompileError(`${fn.name} 参数数量不符：期望 ${fn.params.length}，实得 ${argNodes.length}`);
    }
    const subst = {};
    fn.params.forEach((p, i) => {
      const declared = p.type.name;
      if (fn.typeParams.includes(declared)) {
        // entry 已声明的类型实参优先（字面量 3 本身推断不出 Used）
        const actual = ctx.subst?.[declared] || inferType(argNodes[i], ctx);
        if (subst[declared] && baseType(subst[declared]) !== baseType(actual)) {
          throw new CompileError(`泛型 ${fn.name} 的类型参数 ${declared} 被推断为冲突类型`);
        }
        if (!subst[declared]) subst[declared] = actual;
      }
    });
    return subst;
  }

  // 从一组实参节点提取 基类型 -> 限定作用域 的偏好表
  function preferredScopes(argNodes, ctx) {
    const map = new Map();
    for (const node of argNodes) {
      const tId = inferType(node, ctx);
      const q = qualifierScope(tId);
      if (q) map.set(baseType(tId), q);
    }
    return map;
  }

  // 解析单个实参对应的 Measure 绑定（限定类型优先，回退基类型字典）
  function resolveMeasureForArg(argNode, ctx) {
    const tId = inferType(argNode, ctx);
    const { dict, explicit, scope, entryName } = ctx;
    const fullKey = `Measure|${tId}`;
    if (explicit?.has(fullKey)) {
      const bound = explicit.get(fullKey);
      record({ entry: entryName, trait: MEASURE, type: tId, choice: bound.instanceId,
        impl: bound.name, origin: 'explicit', scope: bound.scope, candidates: [bound.instanceId] });
      return bound;
    }
    if (dict.has(fullKey)) return dict.get(fullKey);
    const inherited = dictGet(dict, MEASURE, tId);
    if (inherited && !inherited.unresolved) return inherited;
    return resolveTrait(MEASURE, tId, scope, entryName, dict, qualifierScope(tId));
  }

  function buildCalleeDict(fnHit, subst, ctx, preferred = new Map()) {
    const { dict, scope, entryName, explicit } = ctx;
    const next = new Map(dict);
    for (const ref of fnHit.fn.constraints) {
      if (ref.name === SAME) {
        // SameMeasure 的判定需要 compare 的两个实参，延迟到 monoFn 按位置处理
        continue;
      }
      const { arg } = normTrait(ref);
      const tId = subst[arg.name] || arg.name;
      const key = dictKey(ref.name, tId);
      if (next.has(key)) continue;
      const fullKey = `${ref.name}|${tId}`;
      if (explicit?.has(fullKey)) {
        const bound = explicit.get(fullKey);
        dictSet(next, ref.name, tId, bound);
        record({ entry: entryName, trait: ref.name, type: tId, choice: bound.instanceId,
          impl: bound.name, origin: 'explicit', scope: bound.scope, candidates: [bound.instanceId] });
        continue;
      }
      if (explicit?.has(key)) {
        const bound = explicit.get(key);
        dictSet(next, ref.name, tId, bound);
        record({ entry: entryName, trait: ref.name, type: tId, choice: bound.instanceId,
          impl: bound.name, origin: 'explicit', scope: bound.scope, candidates: [bound.instanceId] });
        continue;
      }
      const resolved = resolveTrait(ref.name, tId, scope, entryName, next, preferred.get(baseType(tId)));
      if (resolved.unresolved) dictSet(next, ref.name, tId, resolved);
      else dictSet(next, ref.name, tId, resolved);
    }
    return next;
  }

  function monoFn(fnHit, argNodes, ctx) {
    const fn = fnHit.fn;
    const subst = buildSubst(fnHit, argNodes, ctx);
    const preferred = preferredScopes(argNodes, ctx);
    const calleeDict = buildCalleeDict(fnHit, subst, ctx, preferred);
    const localCtx = {
      subst: { ...ctx.subst, ...subst },
      dict: calleeDict, scope: fnHit.scope, entryName: ctx.entryName,
      explicit: ctx.explicit, fnNode: fn,
    };
    // 形参 -> 实参计划
    const argPlans = new Map(fn.params.map((p, i) => [p.name, compileExpr(argNodes[i], ctx)]));
    const bodyCtx = { ...localCtx, argPlans };

    if (fn.name === 'compare') {
      const tName = fn.typeParams[0];
      const tId = baseType(subst[tName] || tName);
      // 按形参位置分别解析两个 Measure 实例（同一基类型、不同作用域可得到不同实例）
      const perArg = argNodes.map(argNode => resolveMeasureForArg(argNode, ctx));
      if (perArg.some(m => m.unresolved)) {
        const reason = perArg.map(m => m.reason).find(Boolean) || `Measure<${tId}> 证据不足`;
        return { kind: 'unresolved', reason };
      }
      const reads = perArg.map((m, i) => {
        const argPlan = argPlans.get(fn.params[i].name);
        const trait = traits.get(MEASURE);
        return { kind: 'dictcall', trait: MEASURE, method: 'read', type: tId,
          instanceId: m.instanceId, impl: m.name,
          unit: trait.methods[0].ret.name, arg: argPlan };
      });
      const sameInstance = perArg[0].instanceId === perArg[1].instanceId;

      // SameMeasure 见证只接受显式证据（entry 的 with 绑定或调用处传证），
      // 绝不因为作用域里“恰好只有一个”就自动选中——缺证据必须保持待核。
      const witness = ctx.explicit?.get(dictKey(SAME, tId));

      if (sameInstance) {
        // 同一语义实例：派生自反见证，相等契约自动满足
        const refl = { instanceId: `derived:refl:${perArg[0].instanceId}`,
          name: '~refl', origin: 'derived', scope: perArg[0].scope };
        record({ entry: ctx.entryName, trait: SAME, type: tId, choice: refl.instanceId,
          impl: '~refl', origin: 'derived', scope: perArg[0].scope,
          measure: perArg[0].instanceId, candidates: [perArg[0].instanceId] });
        return { kind: 'pair', items: reads, type: 'Pair',
          witness: refl.instanceId, witnessOrigin: 'derived' };
      }

      if (!witness) {
        return {
          kind: 'unresolved',
          reason: `SameMeasure<${tId}> 缺少证据：两端 Measure 实例 ${perArg[0].name}/${perArg[1].name} 语义不同，需要显式见证或统一绑定`,
          detail: { kind: 'pendingcompare', trait: SAME, type: tId,
            measures: reads.map(r => r.instanceId) },
        };
      }
      const witnessInst = instances[witness.instanceId];
      if (!witnessInst.measures.includes(perArg[1].instanceId)) {
        return { kind: 'unresolved',
          reason: `见证 ${witnessInst.name} 不能处理实例 ${perArg[1].name}（measures 不匹配）` };
      }
      record({ entry: ctx.entryName, trait: SAME, type: tId, choice: witness.instanceId,
        impl: witnessInst.name, origin: witness.origin, scope: witness.scope,
        candidates: [perArg[0].instanceId, perArg[1].instanceId] });
      const second = { kind: 'unify', witness: witness.instanceId, witnessName: witnessInst.name,
        measure: reads[1].instanceId, node: reads[1] };
      return { kind: 'pair', items: [reads[0], second], type: 'Pair',
        witness: witness.instanceId, witnessOrigin: witness.origin };
    }

    const body = compileExpr(fn.body, bodyCtx);
    return { kind: 'callplan', fn: fn.name, typeArgs: subst, body,
      args: [...argPlans.values()] };
  }

  // ---- 8. 条目编译 ----
  const entryRecords = [];
  function collectEntries(decls, scope) {
    for (const d of decls) {
      if (d.kind === 'entry') entryRecords.push({ ast: d, scope });
      if (d.kind === 'site' || d.kind === 'package') {
        collectEntries(d.decls, scopeById.get(`scope:${d.kind}/${d.name}`));
      }
    }
  }
  collectEntries(ast.decls, root);
  const entryNames = new Set();

  const compiledEntries = entryRecords.map(({ ast: e, scope }) => {
    if (entryNames.has(e.name)) throw new CompileError(`entry ${e.name} 重名`, e.at);
    entryNames.add(e.name);

    const explicit = new Map();
    for (const b of e.withBindings) {
      const { trait, arg } = normTrait(b.trait);
      const tId = typeId(arg);
      const key = dictKey(trait.name, tId);
      let inst;
      if (b.implPath.length > 1) {
        // 限定绑定：作用域名.实现名
        const scopeName = b.implPath[0];
        const target = findScope(scopeName);
        if (!target) throw new CompileError(`entry ${e.name} 绑定的作用域 ${scopeName} 不存在`, e.at);
        inst = Object.values(instances).find(i =>
          i.scope === target.path && i.name === b.impl &&
          i.trait === trait.name && baseType(i.type) === baseType(tId));
      } else {
        const matches = Object.values(instances).filter(i =>
          i.name === b.impl && i.trait === trait.name && baseType(i.type) === baseType(tId));
        if (matches.length > 1) {
          throw new CompileError(
            `entry ${e.name} 的绑定 ${b.impl} 有歧义，需限定作用域（如 ${[...new Set(matches.map(m => scopeById.get(m.scope).name))].join('.metric / ')}.${b.impl}）`,
            e.at);
        }
        inst = matches[0];
      }
      if (!inst) throw new CompileError(`entry ${e.name} 的 with 绑定 ${b.implPath.join('.')} 不是 ${trait.name}<${tId}> 的实例`, e.at);
      const bound = { instanceId: inst.instanceId, name: inst.name, origin: 'explicit', scope: inst.scope };
      explicit.set(key, bound);
      // 限定键：供带站定类型的实参（stationA.Used）精确命中本作用域实例
      explicit.set(`${trait.name}|${inst.scope}.${baseType(tId)}`, bound);
      explicit.set(`${trait.name}|${tId}`, bound);
    }

    const subst = { T: e.typeArgs[0] ? e.typeArgs[0].name : null };
    e.typeArgs.forEach((t, i) => { subst[`T${i}`] = t.name; });

    // 根字典预先放入显式绑定：公共泛型的内部依赖一路继承同一实例，
    // 不会在目标站按“最近定义”被重新接线。同时写入审计，保证可追溯。
    const rootDict = new Map();
    const audited = new Set();
    for (const [k, v] of explicit) {
      rootDict.set(k, v);
      const dedupKey = `${v.instanceId}:${k.split('|')[0]}`;
      if (v.origin === 'explicit' && !audited.has(dedupKey)) {
        audited.add(dedupKey);
        record({ entry: e.name, trait: k.split('|')[0], type: k.split('|').slice(1).join('|'),
          choice: v.instanceId, impl: v.name, origin: 'explicit',
          scope: v.scope, candidates: [v.instanceId] });
      }
    }
    const baseCtx = { subst, dict: rootDict, scope: scope.id, entryName: e.name, explicit, fnNode: null };
    const argPlans = e.args.map(a => compileExpr(a, baseCtx));
    const plan = argPlans.length === 1 ? argPlans[0] : { kind: 'pair', items: argPlans, type: 'Pair' };
    const unresolved = collectUnresolved(plan);

    return {
      ast: e, scope, plan,
      status: unresolved.length ? 'pending' : 'ready',
      pendingReasons: unresolved.map(u => u.reason),
      unit: e.unit ? e.unit.name : null,
      expect: e.expect,
      target: e.target,
      explicit: [...explicit.values()],
    };
  });

  // ---- 9. 相等契约：同一 (能力,类型) 计划树内只允许同一语义实例，
  //        除非差异被显式见证的 unify 覆盖 ----
  for (const entry of compiledEntries) {
    if (entry.status === 'pending') continue;
    const verdict = coherence(entry.plan, instances);
    if (!verdict.ok) {
      entry.status = 'pending';
      entry.pendingReasons = [
        `相等契约冲突：${verdict.bad.trait}<${verdict.bad.type}> 出现多个语义实例 ${verdict.bad.ids.join(' / ')}，且无对应见证`,
      ];
    }
  }

  // ---- 10. 组装内容寻址产物 ----
  const catalog = {};
  for (const id of Object.keys(instances).sort()) catalog[id] = instances[id];
  const catalogFingerprint = hashOf(catalog);
  const scopeTree = scopes.map(s => ({
    id: s.id, kind: s.kind, name: s.name, parent: s.parent,
    path: s.path, imports: [...s.imports].sort(),
  }));

  const body = {
    schema: 'local-instance-artifact/1',
    sourceHash,
    catalog,
    scopeTree,
    entries: compiledEntries.map(en => ({
      name: en.ast.name,
      status: en.status,
      pendingReasons: en.pendingReasons,
      unit: en.unit,
      expect: en.expect,
      target: en.target,
      explicit: en.explicit,
      plan: en.plan,
      at: en.ast.at,
    })),
    audit,
  };
  return { artifactId: hashOf(body, 20), catalogFingerprint, ...body };
}

export function collectUnresolved(plan) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.kind === 'unresolved') { out.push(n); return; }
    for (const key of ['arg', 'node', 'left', 'right', 'object', 'body']) {
      if (n[key]) walk(n[key]);
    }
    for (const key of ['args', 'items']) {
      if (Array.isArray(n[key])) n[key].forEach(walk);
    }
  };
  walk(plan);
  return out;
}

export function coherence(plan, catalog) {
  const seen = new Map(); // trait|type -> instanceId
  const unifyCoverage = []; // {from,to}
  let bad = null;

  const walk = (n) => {
    if (!n || typeof n !== 'object' || bad) return;
    if (n.kind === 'dictcall') {
      const key = `${n.trait}|${n.type}`;
      if (seen.has(key) && seen.get(key) !== n.instanceId) {
        const covered = unifyCoverage.some(c =>
          (c.from === n.instanceId && c.to === seen.get(key)) ||
          (c.to === n.instanceId && c.from === seen.get(key)));
        if (!covered) bad = { trait: n.trait, type: n.type, ids: [seen.get(key), n.instanceId] };
        if (bad) return;
      }
      seen.set(key, n.instanceId);
    }
    if (n.kind === 'unify') {
      const witness = catalog[n.witness];
      if (!witness || witness.kind !== 'witness') { bad = { trait: SAME, type: '?', ids: [n.witness] }; return; }
      if (!witness.measures.includes(n.measure)) {
        bad = { trait: SAME, type: witness.type, ids: [n.witness, n.measure] };
        return;
      }
      const other = witness.measures.find(m => m !== n.measure);
      unifyCoverage.push({ from: n.measure, to: other });
    }
    for (const key of ['arg', 'node', 'left', 'right', 'object', 'body']) {
      if (n[key]) walk(n[key]);
    }
    for (const key of ['args', 'items']) {
      if (Array.isArray(n[key])) n[key].forEach(walk);
    }
  };
  walk(plan);
  return bad ? { ok: false, bad } : { ok: true, map: seen };
}
