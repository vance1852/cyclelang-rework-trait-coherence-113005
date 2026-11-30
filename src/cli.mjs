#!/usr/bin/env node
// 命令行工具：compile / link / run / trace / demo / recompile。
// 只用 Node.js 标准库。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { sha256 } from './identity.mjs';
import { parse } from './parser.mjs';
import { compile } from './compiler.mjs';
import { FileStore, MemoryStore, link, invoke, traceEntry, traceReceipt, DEFAULT_TARGETS } from './linker.mjs';
import { naiveRun } from './naive.mjs';
import { runDemo } from './demo.mjs';

async function readSource(path) {
  const bytes = await readFile(path);
  return { source: bytes.toString('utf8'), sourceHash: sha256(bytes.toString('utf8')) };
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const flag = (name, fallback = null) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : fallback;
  };

  switch (cmd) {
    case 'compile': {
      const srcPath = rest[0];
      const outDir = flag('out', 'build');
      const { source, sourceHash } = await readSource(srcPath);
      const artifact = compile(parse(source), sourceHash);
      const store = new FileStore(join(outDir, 'store'));
      await store.save(artifact);
      print({
        artifactId: artifact.artifactId,
        catalogFingerprint: artifact.catalogFingerprint,
        entries: artifact.entries.map(e => ({ name: e.name, status: e.status,
          pendingReasons: e.pendingReasons, target: e.target, unit: e.unit })),
        instances: Object.values(artifact.catalog).map(i => ({
          instanceId: i.instanceId, name: i.name, trait: i.trait, type: i.type,
          scope: i.scope, kind: i.kind,
        })),
      });
      break;
    }

    case 'link': {
      const store = new FileStore(join(flag('store', 'build/store')));
      const artifact = await store.load(rest[0]);
      const target = flag('target', 'static');
      const entries = flag('entries') ? flag('entries').split(',') : undefined;
      print(link(artifact, target, { entries }));
      break;
    }

    case 'run': {
      const store = new FileStore(join(flag('store', 'build/store')));
      const target = flag('target');
      const evidence = flag('evidence') ? JSON.parse(await readFile(flag('evidence'), 'utf8')) : undefined;
      const receipt = await invoke(store, rest[0], rest[1], { target, evidence });
      print(receipt);
      break;
    }

    case 'trace': {
      const store = new FileStore(join(flag('store', 'build/store')));
      if (rest[0]?.startsWith('rcpt:')) {
        print(await traceReceipt(store, rest[0].slice(5)));
      } else {
        const artifact = await store.load(rest[0]);
        print(traceEntry(artifact, rest[1]));
      }
      break;
    }

    case 'recompile': {
      // 维护员换定义/换目标再编译：输出新产物，同时证明旧产物仍在库中且可执行
      const srcPath = rest[0];
      const outDir = flag('out', 'build');
      const store = new FileStore(join(outDir, 'store'));
      const before = await store.list();
      const { source, sourceHash } = await readSource(srcPath);
      const artifact = compile(parse(source), sourceHash);
      await store.save(artifact);
      const after = await store.list();
      print({ newArtifactId: artifact.artifactId, priorArtifactsKept: before,
        allArtifacts: after, immutable: before.every(id => after.includes(id)) });
      break;
    }

    case 'naive': {
      // 反例：按名字就近重选（只用于对照）
      const store = new FileStore(join(flag('store', 'build/store')));
      const artifact = await store.load(rest[0]);
      print(naiveRun(artifact, rest[1]));
      break;
    }

    case 'demo': {
      const outDir = flag('out', 'build');
      await mkdir(outDir, { recursive: true });
      const report = await runDemo({
        store: new FileStore(join(outDir, 'store')),
        sourcePath: flag('source', 'fixtures/program2.lang'),
        write: async (name, data) => {
          await mkdir(dirname(join(outDir, name)), { recursive: true });
          await writeFile(join(outDir, name), JSON.stringify(data, null, 2));
        },
      });
      print(report);
      break;
    }

    default:
      console.log(`用法:
  node src/cli.mjs compile <源文件> [--out build]
  node src/cli.mjs link <artifactId> --target static|dynamic [--entries e1,e2] [--store build/store]
  node src/cli.mjs run <artifactId> <entry> [--target t] [--evidence evidence.json] [--store ...]
  node src/cli.mjs trace <artifactId> <entry> | trace rcpt:<receiptId> [--store ...]
  node src/cli.mjs recompile <源文件> [--out build]
  node src/cli.mjs naive <artifactId> <entry> [--store ...]
  node src/cli.mjs demo [--source fixtures/program2.lang] [--out build]`);
  }
}

main().catch((err) => {
  console.error('失败：' + err.message);
  process.exitCode = 1;
});

export { readSource, MemoryStore, DEFAULT_TARGETS, resolve };
