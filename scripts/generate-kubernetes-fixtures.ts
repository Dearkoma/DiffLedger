import { mkdirSync, writeFileSync } from 'node:fs';
import { validateScenarioSet } from '../src/scenario/index.ts';

const scenarioSet = validateScenarioSet({
  schemaVersion: 1,
  scenarios: [
    { id: 'web-order', target: 'kubernetes', input: { service: 'web', method: 'GET', path: '/order' }, normalization: [] },
    { id: 'api-price', target: 'kubernetes', input: { service: 'api', method: 'GET', path: '/price' }, normalization: [] },
  ],
});
mkdirSync('fixtures/kubernetes', { recursive: true });
writeFileSync('fixtures/kubernetes/scenarios.json', `${JSON.stringify(scenarioSet, null, 2)}\n`);
