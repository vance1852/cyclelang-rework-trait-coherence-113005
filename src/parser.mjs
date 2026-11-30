// 递归下降语法分析器。
//
// 程序由顶层声明组成：
//   trait 名称<T> { 方法(T) -> 类型; }
//   package 名称 { 声明... }
//   site 名称 { 声明... }
//   impl 能力<类型> = 实例名 { 方法/字段... }
//   fn 名称<T...>(形参) where 约束... = 表达式;
//   entry 名称<T...>(实参) -> 单位 [expect ...] [with 绑定...] [on target];
//   import 限定名;
// 块内可省略分号（以 } 结束），块外以分号结束。

import { tokenize } from './lexer.mjs';

export class ParseError extends Error {}

export function parse(source) {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = (off = 0) => tokens[pos + off];
  const at = (value) => peek().type !== 'eof' && peek().value === value;
  const atType = (type) => peek().type === type;

  function take(value) {
    if (at(value)) return tokens[pos++];
    throw new ParseError(`期望 ${JSON.stringify(value)}，得到 ${JSON.stringify(peek().value)} (${peek().line}:${peek().col})`);
  }
  function consume(value) {
    if (at(value)) { pos++; return true; }
    return false;
  }
  function ident() {
    const t = peek();
    if (t.type !== 'ident') throw new ParseError(`期望标识符，得到 ${JSON.stringify(t.value)} (${t.line}:${t.col})`);
    pos++;
    return t.value;
  }
  function loc() {
    const t = peek();
    return { line: t.line, col: t.col };
  }
  function semicolon() {
    if (at(';')) { pos++; return; }
    // 允许右花括号或文件结尾省略分号
    if (at('}') || atType('eof')) return;
    throw new ParseError(`期望 ';' 或 '}'，得到 ${JSON.stringify(peek().value)} (${peek().line}:${peek().col})`);
  }

  // 类型：name 或 name<A,B> 或 A.name（限定类型）
  function parseType() {
    let name = ident();
    const qualifiers = [];
    while (consume('.')) {
      qualifiers.push(name);
      name = ident();
    }
    const args = [];
    if (consume('<')) {
      do { args.push(parseType()); } while (consume(','));
      take('>');
    }
    return { kind: 'type', name, args, qualifiers };
  }

  // trait 的类型形参是裸标识符
  function parseTypeParams() {
    const params = [];
    if (consume('<')) {
      do { params.push(ident()); } while (consume(','));
      take('>');
    }
    return params;
  }

  // entry 的类型实参可以是限定类型 stationA.Used
  function parseTypeArgs() {
    const args = [];
    if (consume('<')) {
      do { args.push(parseType()); } while (consume(','));
      take('>');
    }
    return args;
  }

  // 能力引用：Name<T> 或 Name（单参数时省略）
  function parseTraitRef() {
    const name = ident();
    let arg;
    if (consume('<')) {
      arg = parseType();
      take('>');
    }
    return { kind: 'traitRef', name, arg };
  }

  // ---- 表达式 ----
  function parseExpr() { return parseBinary(); }

  function parseBinary() {
    let left = parseUnary();
    while (at('+') || at('-') || at('*') || at('/')) {
      const op = tokens[pos++].value;
      const right = parseUnary();
      left = { kind: 'binop', op, left, right };
    }
    return left;
  }
  function parseUnary() {
    if (at('-')) { pos++; return { kind: 'binop', op: '-', left: { kind: 'num', value: 0 }, right: parseUnary() }; }
    return parsePrimary();
  }
  function parsePrimary() {
    const t = peek();
    if (t.type === 'num') { pos++; return { kind: 'num', value: t.value }; }
    if (t.type === 'str') { pos++; return { kind: 'str', value: t.value }; }
    if (t.type === 'ident') {
      pos++;
      let node = { kind: 'var', name: t.value };
      // 限定名 A.x / common.g 与链式点访问
      while (consume('.')) {
        const member = ident();
        node = { kind: 'member', object: node, name: member };
      }
      // 调用，或带类型标注的实参 stationA.Used(3) / Used(3)
      if (consume('(')) {
        const args = [];
        if (!at(')')) {
          do { args.push(parseExpr()); } while (consume(','));
        }
        take(')');
        const headName = node.kind === 'var' ? node.name : node.name;
        const isTypeCtor = /^[A-Z]/.test(headName);
        if (isTypeCtor && args.length === 1) {
          // 类型构造写法：把限定名还原为类型节点（链首是作用域，链尾是类型名）
          const chain = [];
          let cur = node;
          while (cur.kind === 'member') { chain.unshift(cur.name); cur = cur.object; }
          chain.unshift(cur.name);
          node = {
            kind: 'typed',
            type: { kind: 'type', name: chain.at(-1), args: [], qualifiers: chain.slice(0, -1) },
            value: args[0],
          };
        } else {
          node = { kind: 'call', callee: node, args };
        }
      }
      return node;
    }
    if (consume('[')) {
      const items = [];
      if (!at(']')) {
        do { items.push(parseExpr()); } while (consume(','));
      }
      take(']');
      return { kind: 'array', items };
    }
    if (consume('(')) {
      const e = parseExpr();
      take(')');
      return e;
    }
    throw new ParseError(`无法解析表达式，得到 ${JSON.stringify(t.value)} (${t.line}:${t.col})`);
  }

  // ---- impl 成员：方法 f(...) = expr; 或字段 f = 常量; ----
  function parseImplMember(implName) {
    const atLoc = loc();
    const name = ident();
    if (at('(')) {
      pos++;
      const params = [];
      if (!at(')')) {
        do { params.push(ident()); } while (consume(','));
      }
      take(')');
      take('=');
      const body = parseExpr();
      semicolon();
      return { kind: 'method', name, params, body, impl: implName, at: atLoc };
    }
    take('=');
    const value = parseExpr();
    semicolon();
    return { kind: 'field', name, value, impl: implName, at: atLoc };
  }

  function parseImpl() {
    const nodeLoc = loc();
    take('impl');
    const trait = parseTraitRef();
    take('=');
    const name = ident();
    const members = [];
    if (consume('{')) {
      while (!consume('}')) {
        if (atType('eof')) throw new ParseError('impl 块未闭合');
        members.push(parseImplMember(name));
      }
    } else {
      semicolon();
    }
    return { kind: 'impl', trait, name, members, at: nodeLoc };
  }

  function parseTrait() {
    const nodeLoc = loc();
    take('trait');
    const name = ident();
    const params = parseTypeParams();
    take('{');
    const methods = [];
    while (!consume('}')) {
      if (atType('eof')) throw new ParseError('trait 块未闭合');
      const mLoc = loc();
      const method = ident();
      take('(');
      const mParams = [];
      if (!at(')')) {
        do { mParams.push(parseType()); } while (consume(','));
      }
      take(')');
      take('->');
      const ret = parseType();
      semicolon();
      methods.push({ kind: 'methodSig', name: method, params: mParams, ret, at: mLoc });
    }
    return { kind: 'trait', name, params, methods, at: nodeLoc };
  }

  function parseFn() {
    const nodeLoc = loc();
    take('fn');
    const name = ident();
    const typeParams = parseTypeParams();
    take('(');
    const params = [];
    if (!at(')')) {
      do {
        const pname = ident();
        take(':');
        const ptype = parseType();
        params.push({ name: pname, type: ptype });
      } while (consume(','));
    }
    take(')');
    const constraints = [];
    if (consume('where')) {
      do {
        const trait = parseTraitRef();
        constraints.push(trait);
      } while (consume(','));
    }
    take('=');
    const body = parseExpr();
    semicolon();
    return { kind: 'fn', name, typeParams, params, constraints, body, at: nodeLoc };
  }

  // entry e<Used>(...) -> unit [expect n] [with Measure<Used> = implName]... [on target];
  function parseEntry() {
    const nodeLoc = loc();
    take('entry');
    const name = ident();
    const typeArgs = parseTypeArgs();
    take('(');
    const args = [];
    if (!at(')')) {
      do { args.push(parseExpr()); } while (consume(','));
    }
    take(')');
    let unit = null;
    if (consume('->')) unit = parseType();
    let expect = null;
    if (consume('expect')) expect = parseExpr();
    const withBindings = [];
    while (at('with')) {
      pos++;
      do {
        const trait = parseTraitRef();
        take('=');
        // 支持限定实现名 A.metric / stationB.bridgeTicks
        const implParts = [ident()];
        while (consume('.')) implParts.push(ident());
        withBindings.push({ trait, impl: implParts.at(-1), implPath: implParts });
      } while (consume(','));
    }
    let target = null;
    if (consume('on')) target = ident();
    semicolon();
    return { kind: 'entry', name, typeArgs, args, unit, expect, withBindings, target, at: nodeLoc };
  }

  function parseImport() {
    const nodeLoc = loc();
    take('import');
    const parts = [ident()];
    while (consume('.')) parts.push(ident());
    semicolon();
    return { kind: 'import', parts, at: nodeLoc };
  }

  function parseBlock(kind) {
    const nodeLoc = loc();
    take(kind);
    const name = ident();
    take('{');
    const decls = [];
    while (!consume('}')) {
      if (atType('eof')) throw new ParseError(`${kind} 块未闭合`);
      decls.push(parseDecl());
    }
    return { kind, name, decls, at: nodeLoc };
  }

  function parseDecl() {
    if (at('trait')) return parseTrait();
    if (at('impl')) return parseImpl();
    if (at('fn')) return parseFn();
    if (at('entry')) return parseEntry();
    if (at('import')) return parseImport();
    if (at('site')) return parseBlock('site');
    if (at('package')) return parseBlock('package');
    const t = peek();
    throw new ParseError(`无法识别的声明 ${JSON.stringify(t.value)} (${t.line}:${t.col})`);
  }

  const program = { kind: 'program', decls: [] };
  while (!atType('eof')) program.decls.push(parseDecl());
  return program;
}
