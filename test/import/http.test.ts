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

test('OpenAPI YAML/JSON parameters, request bodies and local refs equal HAR import', () => {
  const fromYaml = importOpenApi(readFileSync('fixtures/http/openapi-params.yaml', 'utf8'));
  const fromJson = importOpenApi(readFileSync('fixtures/http/openapi-params.json', 'utf8'));
  const fromHar = importHar(readFileSync('fixtures/http/traffic-params.har', 'utf8'));
  assert.equal(fromYaml.hash, fromJson.hash);
  assert.equal(fromYaml.hash, fromHar.hash);
  assert.deepEqual(fromHar.scenarios.map((scenario) => scenario.input), [
    { method: 'GET', path: '/items/42?limit=2', headers: { 'X-Trace': 'abc' } },
    { method: 'POST', path: '/items/42', body: { name: 'Ada', tags: ['a', 'b'] } },
    { method: 'GET', path: '/search?q=hello%20world&offset=5', headers: { 'X-Trace': 'def' } },
  ]);
});

test('unsupported OpenAPI references and malformed YAML are rejected', () => {
  assert.throws(() => importOpenApi('{"openapi":"3.1.0","paths":{"/x":{"get":{"parameters":[{"$ref":"https://example.com/p.json"}]}}}}'), /external \$ref/);
  assert.throws(() => importOpenApi('{"openapi":"3.1.0","paths":{"/x":{"get":{"parameters":[{"$ref":"#/components/parameters/missing"}]}}}}'), /unresolvable \$ref/);
  assert.throws(() => importOpenApi('openapi: 3.1.0\npaths:\n  /x:\n\tget: {}\n'), /spaces/);
});
