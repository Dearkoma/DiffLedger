import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { importHar, importOpenApi } from '../../src/import/http.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';

test('JSON, OpenAPI and HAR imports produce the same replay identity', () => {
  const json = parseScenarioSet(readFileSync('fixtures/http/scenarios.json', 'utf8'));
  const openapi = importOpenApi(readFileSync('fixtures/http/openapi.json', 'utf8'));
  const har = importHar(readFileSync('fixtures/http/traffic.har', 'utf8'));
  assert.equal(json.hash, openapi.hash);
  assert.equal(json.hash, har.hash);
});

test('invalid OpenAPI and HAR inputs are rejected', () => {
  assert.throws(() => importOpenApi('{"openapi":"2.0","paths":{}}'), /OpenAPI 3/);
  assert.throws(() => importHar('{"log":{}}'), /entries/);
});
