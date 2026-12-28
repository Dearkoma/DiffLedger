import assert from 'node:assert/strict';
import test from 'node:test';
import { emitObservation, startCollector, validateObservationEvent } from '../../src/observe/index.ts';

test('observation model validates call-chain, SQL and external-request evidence', () => {
  const callChain = {
    kind: 'call-chain',
    value: {
      traceId: 'trace-1',
      spans: [{ spanId: 'root', service: 'web', operation: 'GET /order', durationMs: 12.5, status: 'ok' }],
    },
  };
  const sql = { kind: 'sql', value: { statement: 'SELECT 1', operation: 'SELECT', table: 'items', rows: 1 } };
  const external = { kind: 'external-request', value: { method: 'GET', url: 'http://api.local/price', status: 200 } };
  assert.equal(validateObservationEvent(callChain).kind, 'call-chain');
  assert.equal(validateObservationEvent(sql).kind, 'sql');
  assert.equal(validateObservationEvent(external).kind, 'external-request');
  assert.throws(() => validateObservationEvent({ kind: 'call-chain', value: { traceId: 'x', spans: [] } }), /non-empty/);
  assert.throws(() => validateObservationEvent({ kind: 'sql', value: { statement: '' } }), /statement/);
  assert.throws(() => validateObservationEvent({ kind: 'external-request', value: { method: 'GET' } }), /url/);
  assert.throws(() => validateObservationEvent({ kind: 'unknown', value: {} }), /unsupported/);
});

test('observation collector accepts valid evidence and rejects malformed events', async () => {
  const collector = await startCollector();
  try {
    await emitObservation(collector.url, {
      kind: 'external-request',
      value: { method: 'GET', url: 'http://127.0.0.1/dependency' },
    });
    assert.equal(collector.events.length, 1);
    const invalid = await fetch(`${collector.url}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'sql', value: {} }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(collector.events.length, 1);
  } finally {
    await collector.close();
  }
});
