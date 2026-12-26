import { mkdirSync, writeFileSync } from 'node:fs';
import { validateScenarioSet } from '../src/scenario/index.ts';

const scenarioSet = validateScenarioSet({
  schemaVersion: 1,
  scenarios: [
    { id: 'web-order', target: 'compose', input: { service: 'web', method: 'GET', path: '/order' }, normalization: [] },
    { id: 'api-price', target: 'compose', input: { service: 'api', method: 'GET', path: '/price' }, normalization: [] },
  ],
});
mkdirSync('fixtures/compose', { recursive: true });
writeFileSync('fixtures/compose/scenarios.json', `${JSON.stringify(scenarioSet, null, 2)}\n`);
