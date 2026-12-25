import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scenarioIdentity, validateScenarioSet } from '../src/scenario/index.ts';
import { sealRunReport } from '../src/report/index.ts';
import type { RunReportInput } from '../src/report/types.ts';

function fixture(reportId: string, id: number, samples: number[]): RunReportInput {
  const scenarioSet = validateScenarioSet({
    schemaVersion: 1,
    scenarios: [{ id: 'get-user', target: 'http', input: { method: 'GET', path: '/users/1' }, normalization: [] }],
  });
  const scenario = scenarioSet.scenarios[0]!;
  return {
    schemaVersion: 1,
    reportId,
    createdAt: '2026-01-01T00:00:00.000Z',
    code: { revision: reportId, dirty: false, dependenciesHash: 'fixture' },
    scenarioSet,
    environment: {
      os: 'fixture-os',
      arch: 'x64',
      runtime: 'node@24',
      cpuModel: 'fixture-cpu',
      cpuCount: 4,
      memoryBytes: 1024,
      resourceLimits: {},
      datasetHash: 'fixture-data',
      measurementHash: 'fixture-measurement',
    },
    observations: [{
      scenarioId: scenario.id,
      inputHash: scenarioIdentity(scenario).inputHash,
      state: 'observed',
      output: { id, createdAt: '2026-01-01T00:00:00Z' },
      sideEffects: [],
    }],
    performance: [{ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: 1, samples }],
    observer: { name: 'fixture', version: '1', config: {} },
    coverageGaps: [],
    integrity: { evidence: {} },
  };
}

for (const [name, input] of [
  ['baseline', fixture('fixture-baseline', 1, [100, 100, 100, 100])],
  ['current', fixture('fixture-current', 2, [140, 140, 140, 140])],
] as const) {
  const path = join('fixtures', 'reports', `${name}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(sealRunReport(input), null, 2)}\n`);
}
