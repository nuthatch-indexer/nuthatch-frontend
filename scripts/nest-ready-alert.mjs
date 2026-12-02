#!/usr/bin/env node
// Public-nest health only: GET /ready, never RPC or an admin endpoint.

import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_STALL_WINDOW_MS = 15 * 60 * 1000;
const STALL_OVERRIDES = new Map(
  Object.entries({
    // Explicit defaults document the per-nest knob; edit this map for exceptions.
    'beefy-hyperevm': DEFAULT_STALL_WINDOW_MS,
    'maverick-v1-bsc': DEFAULT_STALL_WINDOW_MS,
    'mpamm-monad': DEFAULT_STALL_WINDOW_MS,
    'pharos-eth': DEFAULT_STALL_WINDOW_MS,
    'poh-registry': DEFAULT_STALL_WINDOW_MS,
    'ens-registrar': DEFAULT_STALL_WINDOW_MS,
  }),
);
const TRANSIENT_STATUS = new Set([408, 425, 429]);

export function loadNests(source) {
  const endpoints = new Map();
  for (const match of source.matchAll(/id:\s*'([^']+)'[\s\S]*?endpoint:\s*'([^']+)'/g)) {
    endpoints.set(match[1], match[2]);
  }
  const nests = [...endpoints].map(([id, endpoint]) => ({
    id,
    endpoint,
    stallWindowMs:
      STALL_OVERRIDES.get(id) ?? Number(process.env.NUTHATCH_STALL_WINDOW_MS ?? DEFAULT_STALL_WINDOW_MS),
  }));
  if (!nests.length) throw new Error('No nests found in src/data/public-nests.ts');
  return nests;
}

function validHttpUrl(value, name) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`${name} must be HTTP(S)`);
  return url;
}

export function extractHealth(body) {
  if (!body || typeof body !== 'object' || !Number.isSafeInteger(body.last_block)) {
    throw new Error('invalid JSON: last_block must be a safe integer');
  }
  const seconds = body.freshness?.poll_interval_secs;
  if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds <= 0)) {
    throw new Error('invalid JSON: freshness.poll_interval_secs must be a positive integer');
  }
  return { block: body.last_block, pollIntervalSecs: seconds ?? null };
}

export function updateNest(state, nest, observation, nowMs) {
  const previous = state.nests[nest.id] ?? {};
  const next = {
    badReadings: 0,
    notified: previous.notified ?? false,
    lastBlock: observation.block ?? previous.lastBlock ?? null,
    unchangedSince: previous.unchangedSince ?? null,
    lastChange: null,
  };
  if (observation.ok) {
    if (previous.lastBlock !== observation.block) {
      next.lastBlock = observation.block;
      next.unchangedSince = nowMs;
    } else {
      next.lastBlock = previous.lastBlock;
      next.unchangedSince = previous.unchangedSince ?? nowMs;
    }
    const windowMs = Math.max(nest.stallWindowMs, 3 * (observation.pollIntervalSecs ?? 0) * 1000);
    const stalled = nowMs - next.unchangedSince >= windowMs;
    next.badReadings = stalled ? (previous.badReadings ?? 0) + 1 : 0;
    next.badReason = stalled ? `stalled: /ready is 200 but last_block stayed at ${observation.block} for ${Math.round(windowMs / 1000)} seconds` : null;
  } else {
    next.badReadings = (previous.badReadings ?? 0) + 1;
    next.badReason = observation.reason;
  }
  if (next.badReadings < 2) next.badReason = null;
  if (next.badReason && !next.notified) next.lastChange = { kind: 'bad', reason: next.badReason };
  else if (!next.badReason && next.notified) next.lastChange = { kind: 'recovered' };
  next.notified = next.lastChange ? true : next.notified;
  if (next.lastChange?.kind === 'recovered') next.notified = false;
  return next;
}

export function alertMessage(id, change) {
  return change.kind === 'bad'
    ? `🔴 ${id}: ${change.reason}`
    : `🟢 ${id}: recovered; /ready is 200 and indexing is progressing`;
}

export async function deliverAlert(webhook, message, fetchImpl) {
  const response = await fetchImpl(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Nuthatch Alerter', content: message }),
  });
  if (!response.ok) throw new Error(`Discord webhook returned HTTP ${response.status}`);
}

async function readState(filename) {
  try {
    const state = JSON.parse(await readFile(filename, 'utf8'));
    if (!state.nests || typeof state.nests !== 'object') throw new Error('state.nests is missing');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { nests: {} };
    throw new Error(`Cannot read state ${filename}: ${error.message}`);
  }
}

async function saveState(filename, state) {
  const temporary = `${filename}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, filename);
}

async function fetchWithTimeout(url, options, timeoutMs, fetchImpl) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  return response;
}

export async function checkNest(nest, state, options) {
  const { fetchImpl, nowMs, timeoutMs, dryRun, test, webhook } = options;
  let observation;
  try {
    const response = await fetchWithTimeout(`${nest.endpoint}/ready`, {}, timeoutMs, fetchImpl);
    const text = await response.text();
    if (response.status !== 200) {
      if (response.ok || TRANSIENT_STATUS.has(response.status)) {
        throw new Error(`/ready returned HTTP ${response.status}`);
      }
      observation = { ok: false, reason: `/ready returned HTTP ${response.status}` };
    } else {
      observation = { ok: true, ...extractHealth(JSON.parse(text)) };
    }
  } catch (error) {
    observation = { ok: false, reason: `unreachable or invalid /ready response: ${error.message}` };
  }
  const next = updateNest(state, nest, observation, nowMs);
  state.nests[nest.id] = next;
  if (next.lastChange) {
    const message = alertMessage(nest.id, next.lastChange);
    try {
      if (!dryRun) {
        if (!webhook) throw new Error('NUTHATCH_ALERT_WEBHOOK is not set');
        await deliverAlert(webhook, test ? `TEST ${message}` : message, fetchImpl);
      }
      console.log(`${test ? 'TEST ' : ''}${message}${dryRun ? ' (dry-run; not sent)' : ' (sent)'}`);
    } catch (error) {
      // A failed bad alert remains unacknowledged; a failed recovery remains
      // acknowledged-bad so the next healthy run retries the recovery.
      state.nests[nest.id] = {
        ...next,
        notified: next.lastChange.kind === 'recovered',
        lastChange: next.lastChange,
      };
      console.error(`${nest.id}: alert delivery failed: ${error.message}`);
    }
  }
  return { ...observation, notified: Boolean(next.lastChange), message: next.lastChange ? alertMessage(nest.id, next.lastChange) : null };
}

export async function run(options) {
  const { stateFile, lastRunFile, nests, fetchImpl = fetch, nowMs = Date.now(), dryRun = false, test = false,
    heartbeatUrl = process.env.NUTHATCH_ALERT_HEARTBEAT_URL, webhook = process.env.NUTHATCH_ALERT_WEBHOOK,
    timeoutMs = 15_000 } = options;
  const state = await readState(stateFile);
  const results = [];
  if (test && !dryRun) {
    if (!webhook) throw new Error('NUTHATCH_ALERT_WEBHOOK is not set');
    await deliverAlert(webhook, 'TEST Nuthatch public-nest readiness checker', fetchImpl);
    console.log('TEST Nuthatch public-nest readiness checker (sent)');
  }
  for (const nest of nests) {
    results.push(await checkNest(nest, state, { fetchImpl, nowMs, timeoutMs, dryRun, test, webhook }));
  }
  await saveState(stateFile, state);
  await writeFile(lastRunFile, `${new Date(nowMs).toISOString()}\n`);
  if (heartbeatUrl) {
    try {
      const response = await fetchWithTimeout(validHttpUrl(heartbeatUrl, 'Heartbeat URL'), {}, timeoutMs, fetchImpl);
      if (!response.ok) throw new Error(`heartbeat returned HTTP ${response.status}`);
    } catch (error) {
      console.error(`Heartbeat failed: ${error.message}`);
    }
  }
  return results;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if ([...args].some((arg) => !['--dry-run', '--test'].includes(arg))) {
    throw new Error('Usage: node scripts/nest-ready-alert.mjs [--dry-run | --test]');
  }
  const source = await readFile(new URL('../src/data/public-nests.ts', import.meta.url), 'utf8');
  const stateFile = process.env.NUTHATCH_ALERT_STATE_FILE ?? path.resolve('.nest-ready-alert-state.json');
  const lastRunFile = process.env.NUTHATCH_ALERT_LAST_RUN_FILE ?? `${stateFile}.last-run`;
  await run({
    stateFile,
    lastRunFile,
    nests: loadNests(source),
    dryRun: args.has('--dry-run'),
    test: args.has('--test'),
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
