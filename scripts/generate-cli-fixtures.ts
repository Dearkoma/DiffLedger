import { mkdirSync, writeFileSync } from 'node:fs';
import { validateScenarioSet } from '../src/scenario/index.ts';

const scenarioSet = validateScenarioSet({
  schemaVersion: 1,
  scenarios: [
    {
      id: 'run-cli',
      target: 'cli',
      input: {
        command: 'node',
        args: ['examples/cli-tool/index.ts'],
        env: { WATCH_DIR: 'examples/cli-tool/out' },
        watchDir: 'examples/cli-tool/out',
        stdin: 'impactdiff\n',
      },
      normalization: [],
    },
  ],
});
mkdirSync('fixtures/cli', { recursive: true });
writeFileSync('fixtures/cli/scenarios.json', `${JSON.stringify(scenarioSet, null, 2)}\n`);
