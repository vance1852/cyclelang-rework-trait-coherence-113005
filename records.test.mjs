import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("同一类型的两份实例返回不同值。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.notEqual(records.instances.metric.scale,records.instances.ticks.scale);
  assert.notEqual(records.events[1].instance,records.events[2].instance);
});
