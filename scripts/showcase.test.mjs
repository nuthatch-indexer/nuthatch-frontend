import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const file = (name) => readFile(new URL(`../public/showcase/${name}`, import.meta.url), 'utf8');

test('showcase assets resolve from /showcase as well as /showcase/', async () => {
  const html = await file('index.html');
  for (const [, ref] of html.matchAll(/(?:src|href)="([^"#]+\.(?:css|js))"/g)) {
    assert.equal(new URL(ref, 'https://x.test/showcase').pathname, new URL(ref, 'https://x.test/showcase/').pathname, ref);
  }
  assert.match(await file('app.js'), /fetch\("\/showcase\/configs\//);
});

// the page boots on load; a DOM that never answers is enough to reach its helpers
async function load() {
  const node = new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => '' : node), apply: () => node, set: () => true });
  const context = vm.createContext({
    document: node, location: { search: '', href: 'https://x.test/showcase' }, localStorage: {},
    matchMedia: () => ({}), fetch: () => new Promise(() => {}), URL, URLSearchParams,
  });
  vm.runInContext(await file('app.js'), context);
  return context;
}

test('only columns wider than 64 bits are read through *_dec', async () => {
  const columns = [
    { name: 'streamId', sol_type: 'uint256', storage: 'word32' },
    { name: 'rate', sol_type: 'uint128', storage: 'word16' },
    { name: 'cliffTime', sol_type: 'uint40', storage: 'u64' },
    { name: 'tick', sol_type: 'int24', storage: 'i64' },
  ];
  const context = await load();
  const picked = columns.map((c) => vm.runInContext('numCol', context)(columns, c.name));
  assert.deepEqual(picked, ['"streamId_dec"', '"rate_dec"', '"cliffTime"', '"tick"']);
});

test('a time column is never inferred as the amount', async () => {
  const infer = vm.runInContext('infer', await load());
  const column = (name, sol_type, storage, indexed = false) => ({ name, sol_type, storage, indexed });
  const amountOf = (cfg, columns) => infer(cfg, [{ table: 't', columns }]).amount;
  const sablier = JSON.parse(await file('configs/sablier-xdc.json'));
  const stream = [column('streamId', 'uint256', 'word32', true), column('cliffTime', 'uint40', 'u64')];
  assert.equal(amountOf(sablier, stream), undefined);
  assert.equal(amountOf({}, [...stream, column('deposit', 'uint128', 'word16')]), 'deposit');
  assert.equal(amountOf({}, [column('value', 'uint256', 'word32')]), 'value');
});
