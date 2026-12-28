import type { ScenarioSet } from '../scenario/index.ts';

export type EnvironmentFingerprint = {
  os: string;
  arch: string;
  runtime: string;
  cpuModel: string;
  cpuCount: number;
  memoryBytes: number;
  resourceLimits: Record<string, string | number>;
  toolchains?: Record<string, string>;
  datasetHash: string;
  measurementHash: string;
};

export type Observation = {
  scenarioId: string;
  inputHash: string;
  state: 'observed' | 'unknown';
  reason?: string;
  output?: unknown;
  sideEffects?: Array<{ kind: string; value: unknown }>;
};

export type PerformanceSeries = {
  scenarioId: string;
  metric: 'latencyMs' | 'throughputPerSecond' | 'cpuPct' | 'memoryBytes' | 'diskBytes' | 'networkBytes';
  unit: string;
  warmupSamples: number;
  samples: number[];
  service?: string;
};

export type CoverageGap = {
  kind: 'scenario-not-run' | 'input-not-covered' | 'observation-unavailable' | 'metric-unavailable' | 'replay-risk';
  scenarioId?: string;
  reason: string;
};

export type CodeState = {
  revision: string;
  dirty: boolean;
  dependenciesHash: string;
};

export type HardwareLinkRef = {
  callId: string;
  recordPath: string;
  projectHash: string;
};

export type CorrectionRef = {
  correctsReportId: string;
  correctsReportHash: string;
  reason?: string;
};

export type RunReportInput = {
  schemaVersion: 1 | 2;
  reportId: string;
  createdAt: string;
  code: CodeState;
  scenarioSet: ScenarioSet;
  environment: EnvironmentFingerprint;
  observations: Observation[];
  performance: PerformanceSeries[];
  observer: {
    name: string;
    version: string;
    config: Record<string, unknown>;
    overheadMs?: number;
  };
  coverageGaps: CoverageGap[];
  hardwareLink?: HardwareLinkRef;
  correction?: CorrectionRef;
  integrity: {
    evidence: Record<string, string>;
  };
};

export type RunReport = RunReportInput & {
  integrity: RunReportInput['integrity'] & {
    algorithm: 'sha256';
    reportHash: string;
  };
};
