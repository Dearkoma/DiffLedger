import { createHash } from 'node:crypto';
import { scenarioIdentity, validateScenarioSet, type ScenarioSet } from '../../src/scenario/index.ts';
import type { RunReportInput } from '../../src/report/types.ts';

export function makeScenarioSet(): ScenarioSet {
  return validateScenarioSet({
    schemaVersion: 1,
    scenarios: [
      {
        id: 'get-user',
        target: 'http',
        input: { method: 'GET', path: '/users/1' },
        normalization: [],
      },
    ],
  });
}

export function makeReportInput(): RunReportInput {
  const scenarioSet = makeScenarioSet();
  const scenario = scenarioSet.scenarios[0]!;
  return {
    schemaVersion: 1,
    reportId: 'run-baseline',
    createdAt: '2026-12-26T00:00:00.000Z',
    code: { revision: 'abc123', dirty: false, dependenciesHash: 'deps-1' },
    scenarioSet,
    environment: {
      os: 'linux',
      arch: 'x64',
      runtime: 'node@24',
      cpuModel: 'test-cpu',
      cpuCount: 4,
      memoryBytes: 8_000_000_000,
      resourceLimits: { cpus: 2, memory: '2g' },
      datasetHash: 'dataset-1',
      measurementHash: 'measurement-1',
    },
    observations: [
      {
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: { id: 1, createdAt: '2026-01-01T00:00:00Z' },
        sideEffects: [],
      },
    ],
    performance: [
      {
        scenarioId: scenario.id,
        metric: 'latencyMs',
        unit: 'ms',
        warmupSamples: 2,
        samples: [100, 102, 98, 101, 99, 100],
      },
    ],
    coverageGaps: [],
    observer: { name: 'fixture-observer', version: '1', config: { detailed: true } },
    integrity: {
      evidence: { 'artifact.txt': createHash('sha256').update('old evidence').digest('hex') },
    },
  };
}
