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

test('only columns wider than 64 bits are read through *_dec', async () => {
  const columns = [
    { name: 'streamId', sol_type: 'uint256', storage: 'word32' },
    { name: 'rate', sol_type: 'uint128', storage: 'word16' },
    { name: 'cliffTime', sol_type: 'uint40', storage: 'u64' },
    { name: 'tick', sol_type: 'int24', storage: 'i64' },
  ];
  // the page boots on load; a DOM that never answers is enough to reach its helpers
  const node = new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => '' : node), apply: () => node, set: () => true });
  const context = vm.createContext({
    document: node, location: { search: '', href: 'https://x.test/showcase' }, localStorage: {},
    matchMedia: () => ({}), fetch: () => new Promise(() => {}), URL, URLSearchParams,
  });
  vm.runInContext(await file('app.js'), context);
  const picked = columns.map((c) => vm.runInContext('numCol', context)(columns, c.name));
  assert.deepEqual(picked, ['"streamId_dec"', '"rate_dec"', '"cliffTime"', '"tick"']);
});
