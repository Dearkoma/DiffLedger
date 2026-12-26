import { mkdirSync, writeFileSync } from 'node:fs';
import { validateScenarioSet } from '../src/scenario/index.ts';

const scenarioSet = validateScenarioSet({
  schemaVersion: 1,
  scenarios: [
    {
      id: 'price-ok',
      target: 'library',
      input: { module: 'examples/library-python/price.py', exportName: 'get_price', args: [1] },
      normalization: [],
    },
    {
      id: 'price-error',
      target: 'library',
      input: { module: 'examples/library-python/price.py', exportName: 'get_price', args: [0] },
      normalization: [],
    },
  ],
});
mkdirSync('fixtures/library', { recursive: true });
writeFileSync('fixtures/library/python.json', `${JSON.stringify(scenarioSet, null, 2)}\n`);
