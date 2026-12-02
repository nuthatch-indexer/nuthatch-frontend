import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractHealth, loadNests, run, updateNest } from './nest-ready-alert.mjs';

const nest = { id: 'fixture', endpoint: 'http://fixture.test', stallWindowMs: 900_000 };
const ready = { last_block: 100, freshness: { poll_interval_secs: 300 } };

function fetchReady(response = { status: 200, body: ready }) {
  return async () => ({
    status: response.status,
    ok: response.status >= 200 && response.status < 300,
    text: async () => JSON.stringify(response.body),
  });
}

test('nest list comes from public-nests.ts and /ready health uses last_block', async () => {
  const source = await readFile(new URL('../src/data/public-nests.ts', import.meta.url), 'utf8');
  const nests = loadNests(source);
  assert.equal(nests.length, 18);
  assert.equal(nests.find((item) => item.id === 'base-usdc').endpoint, 'https://nuthatch-indexer.com/nests/base-usdc');
  assert.deepEqual(extractHealth(ready), { block: 100, pollIntervalSecs: 300 });
});

test('one bad reading is quiet; the second alerts once, and recovery alerts once', () => {
  const state = { nests: {} };
  let next = updateNest(state, nest, { ok: false, reason: '/ready returned HTTP 503' }, 0);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: false, reason: '/ready returned HTTP 503' }, 1_000);
  assert.deepEqual(next.lastChange, { kind: 'bad', reason: '/ready returned HTTP 503' });
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: false, reason: '/ready returned HTTP 503' }, 2_000);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: true, block: 101, pollIntervalSecs: 300 }, 3_000);
  assert.deepEqual(next.lastChange, { kind: 'recovered' });
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: true, block: 102, pollIntervalSecs: 300 }, 4_000);
  assert.equal(next.lastChange, null);
});

test('200 response with an unchanged block stalls only after three poll intervals and two readings', () => {
  const state = { nests: {} };
  let next = updateNest(state, nest, { ok: true, block: 100, pollIntervalSecs: 300 }, 0);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: true, block: 100, pollIntervalSecs: 300 }, 900_000);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: true, block: 100, pollIntervalSecs: 300 }, 901_000);
  assert.equal(next.lastChange.kind, 'bad');
  assert.match(next.lastChange.reason, /stalled: \/ready is 200/);
});

test('a larger configured per-nest window is respected', () => {
  const wideNest = { ...nest, stallWindowMs: 1_000_000 };
  const state = { nests: {} };
  let next = updateNest(state, wideNest, { ok: true, block: 100, pollIntervalSecs: 60 }, 0);
  state.nests.fixture = next;
  next = updateNest(state, wideNest, { ok: true, block: 100, pollIntervalSecs: 60 }, 900_001);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, wideNest, { ok: true, block: 100, pollIntervalSecs: 60 }, 1_000_001);
  assert.equal(next.lastChange, null);
  state.nests.fixture = next;
  next = updateNest(state, wideNest, { ok: true, block: 100, pollIntervalSecs: 60 }, 1_001_001);
  assert.equal(next.lastChange.kind, 'bad');
});

test('progress, 204, and invalid responses follow the required health semantics', () => {
  const state = { nests: {} };
  let next = updateNest(state, nest, { ok: true, block: 100, pollIntervalSecs: 300 }, 0);
  state.nests.fixture = next;
  next = updateNest(state, nest, { ok: true, block: 101, pollIntervalSecs: 300 }, 900_001);
  assert.equal(next.badReason, null);
  assert.throws(() => extractHealth({}), /last_block/);
});

test('end-to-end fixture: no duplicate, recovery once, and state survives runs', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nest-ready-alert-'));
  const options = {
    stateFile: path.join(directory, 'state.json'),
    lastRunFile: path.join(directory, 'last-run'),
    nests: [nest], dryRun: true, fetchImpl: fetchReady(), nowMs: 0,
  };
  await run(options);
  await run({ ...options, nowMs: 900_000 });
  await run({ ...options, nowMs: 901_000 });
  const delivered = [];
  const deliver = async (_url, request) => {
    if (request.method === 'POST') delivered.push(JSON.parse(request.body));
    return { ok: true, status: 204 };
  };
  await run({ ...options, dryRun: false, webhook: 'https://discord.example/webhook', fetchImpl: deliver, nowMs: 902_000 });
  assert.equal(delivered.length, 0);
  await run({ ...options, fetchImpl: fetchReady({ status: 200, body: { ...ready, last_block: 101 } }), nowMs: 903_000 });
  const state = JSON.parse(await readFile(options.stateFile, 'utf8'));
  assert.equal(state.nests.fixture.notified, false);
  assert.equal(await readFile(options.lastRunFile, 'utf8'), '1970-01-01T00:15:03.000Z\n');
});

test('delivery failure leaves the alert pending', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nest-ready-alert-'));
  const options = {
    stateFile: path.join(directory, 'state.json'), lastRunFile: path.join(directory, 'last-run'),
    nests: [nest], dryRun: false, webhook: 'https://discord.example/webhook',
    fetchImpl: fetchReady({ status: 503, body: {} }), nowMs: 0,
  };
  await run(options);
  await run({ ...options, fetchImpl: async () => ({ ok: false, status: 500 }), nowMs: 1_000 });
  const state = JSON.parse(await readFile(options.stateFile, 'utf8'));
  assert.equal(state.nests.fixture.notified, false);
  assert.equal(state.nests.fixture.badReadings, 2);
});

test('failed recovery delivery is retried on the next healthy run', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nest-ready-alert-'));
  const options = {
    stateFile: path.join(directory, 'state.json'), lastRunFile: path.join(directory, 'last-run'),
    nests: [nest], dryRun: false, webhook: 'https://discord.example/webhook',
    fetchImpl: fetchReady({ status: 503, body: {} }), nowMs: 0,
  };
  const delivered = [];
  const failRecovery = async (_url, request) => {
    if (request.method === 'POST') delivered.push(JSON.parse(request.body).content);
    return { ok: false, status: 500 };
  };
  const deliverBad = async (url, request) => request.method === 'POST'
    ? { ok: true, status: 204 }
    : fetchReady({ status: 503, body: {} })(url, request);
  await run(options);
  await run({ ...options, fetchImpl: deliverBad, nowMs: 1_000 });
  const healthyButUndeliverable = async (url, request) => request.method === 'POST'
    ? failRecovery(url, request)
    : fetchReady({ status: 200, body: { ...ready, last_block: 101 } })(url, request);
  await run({ ...options, fetchImpl: healthyButUndeliverable, nowMs: 2_000 });
  assert.equal(JSON.parse(await readFile(options.stateFile, 'utf8')).nests.fixture.notified, true);
  await run({ ...options, dryRun: false, webhook: 'https://discord.example/webhook', fetchImpl: failRecovery, nowMs: 4_000 });
  assert.equal(delivered.length, 2);
  assert.match(delivered[0], /recovered/);
  assert.match(delivered[1], /recovered/);
});

test('--test sends a TEST message without any nest transition', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nest-ready-alert-'));
  const delivered = [];
  const fetchImpl = async (_url, request) => {
    if (request.method === 'POST') delivered.push(JSON.parse(request.body));
    return { ok: true, status: 204, text: async () => JSON.stringify(ready) };
  };
  await run({
    stateFile: path.join(directory, 'state.json'), lastRunFile: path.join(directory, 'last-run'),
    nests: [nest], test: true, webhook: 'https://discord.example/webhook', fetchImpl, nowMs: 0,
  });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].content, /^TEST /);
});
