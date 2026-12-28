import { mkdirSync, writeFileSync } from 'node:fs';
import { validateScenarioSet } from '../src/scenario/index.ts';
import { httpScenarioId, type HttpScenarioInput } from '../src/import/http.ts';

const entries: HttpScenarioInput[] = ['/status', '/header', '/body', '/external'].map((path) => ({ method: 'GET', path }));
const scenarios = validateScenarioSet({
  schemaVersion: 1,
  scenarios: entries.map((input) => ({ id: httpScenarioId(input.method, input.path), target: 'http', input, normalization: [] })),
});
mkdirSync('fixtures/http', { recursive: true });
writeFileSync('fixtures/http/scenarios.json', `${JSON.stringify(scenarios, null, 2)}\n`);
writeFileSync('fixtures/http/openapi.json', `${JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'fixture', version: '1' },
  paths: Object.fromEntries(entries.map((input) => [input.path, {
    get: { 'x-diffledger-input': input, responses: { 200: { description: 'ok' } } },
  }])),
}, null, 2)}\n`);
writeFileSync('fixtures/http/traffic.har', `${JSON.stringify({
  log: {
    version: '1.2',
    creator: { name: 'diffledger-fixture', version: '1' },
    entries: entries.map((input) => ({
      request: { method: input.method, url: `http://example.test${input.path}`, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1 },
      response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], content: { size: 0, mimeType: 'application/json' }, cookies: [], redirectURL: '', headersSize: -1, bodySize: -1 },
      cache: {},
      timings: { wait: 0, receive: 0 },
    })),
  },
}, null, 2)}\n`);
