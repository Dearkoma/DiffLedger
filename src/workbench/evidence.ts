import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareReports, summarizeSeries, type ComparisonResult, type PerformanceSummary } from '../compare/index.ts';
import { parseRunReport } from '../report/index.ts';
import type { CoverageGap, PerformanceSeries, RunReport } from '../report/types.ts';
import {
  verifyChainedReport,
  verifyFidelityReportHash,
  type FidelityChainReport,
} from '../../packages/fidelityfile/src/core/index.ts';
import type { EventKind, FidelityEvent, FidelityReport, RoundTrip } from '../../packages/fidelityfile/src/report/types.ts';

export type ActiveRunView = { state: string; completed: boolean; runner?: string; reportFile?: string; error?: string };

export type EvidenceRunSummary = {
  reportId: string;
  createdAt: string;
  code: RunReport['code'];
  scenarioCount: number;
  observationCount: number;
  coverageGapCount: number;
  scenarioIds: string[];
};

export type PerformanceSeriesView = PerformanceSeries & { summary: PerformanceSummary };

export type PerformanceReportView = {
  reportId: string;
  createdAt: string;
  series: PerformanceSeriesView[];
};

export type EvidenceFidelityView = {
  reportId: string;
  createdAt: string;
  eventCount: number;
  losses: Record<EventKind, number>;
  events: FidelityEvent[];
  unknownCount: number;
  mappingCoverage: { checked: string[]; unchecked: string[] };
  roundTrip: RoundTrip;
  steps?: Array<{ step: string; roundTrip: RoundTrip }>;
};

export type EvidenceModel = {
  activeRun: ActiveRunView;
  viewState: 'incomplete' | 'final';
  reports: EvidenceRunSummary[];
  behavior: ComparisonResult['behavior'] | null;
  performanceHistory: PerformanceReportView[];
  comparability: {
    baselineReportId: string;
    currentReportId: string;
    status: ComparisonResult['performance']['status'];
    comparable: boolean;
    reasons: string[];
    comparisons: ComparisonResult['performance']['comparisons'];
    percentChanges: ComparisonResult['performance']['percentChanges'];
  } | null;
  coverageGaps: {
    reports: Array<{ reportId: string; gaps: CoverageGap[] }>;
    comparison: CoverageGap[];
  };
  fidelity: EvidenceFidelityView[];
  unreadable: Array<{ file: string; error: string }>;
};

const eventKinds: readonly EventKind[] = ['preserved', 'removed', 'degraded', 'flattened', 'approximated', 'opaque', 'unknown'];

function listJsonFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
}

function fidelityView(report: FidelityReport | FidelityChainReport): EvidenceFidelityView {
  const losses = Object.fromEntries(eventKinds.map((kind) => [kind, 0])) as Record<EventKind, number>;
  for (const event of report.events) losses[event.kind] += 1;
  return {
    reportId: report.reportId,
    createdAt: report.createdAt,
    eventCount: report.events.length,
    losses,
    events: report.events,
    unknownCount: losses.unknown,
    mappingCoverage: { checked: [...report.coverage.checked], unchecked: [...report.coverage.unchecked] },
    roundTrip: report.roundTrip,
    ...('steps' in report ? { steps: report.steps.map((step) => ({ step: step.step, roundTrip: step.roundTrip })) } : {}),
  };
}

export function buildEvidenceModel(dataDir: string, activeRun: ActiveRunView = { state: 'idle', completed: false }): EvidenceModel {
  const unreadable: Array<{ file: string; error: string }> = [];
  const reports: RunReport[] = [];
  for (const file of listJsonFiles(join(dataDir, 'reports'))) {
    try {
      reports.push(parseRunReport(readFileSync(join(dataDir, 'reports', file), 'utf8')));
    } catch (error) {
      unreadable.push({ file: `reports/${file}`, error: error instanceof Error ? error.message : String(error) });
    }
  }
  reports.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.reportId.localeCompare(right.reportId));
  const fidelity: EvidenceFidelityView[] = [];
  for (const file of listJsonFiles(join(dataDir, 'fidelity'))) {
    try {
      const value = JSON.parse(readFileSync(join(dataDir, 'fidelity', file), 'utf8')) as unknown;
      const parsed = typeof value === 'object' && value !== null && (value as { schemaVersion?: unknown }).schemaVersion === 2
        ? verifyChainedReport(value)
        : verifyFidelityReportHash(value);
      fidelity.push(fidelityView(parsed));
    } catch (error) {
      unreadable.push({ file: `fidelity/${file}`, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const comparison = reports.length >= 2 ? compareReports(reports[reports.length - 2]!, reports[reports.length - 1]!) : null;
  const baseline = reports.length >= 2 ? reports[reports.length - 2]! : undefined;
  const current = reports.length >= 2 ? reports[reports.length - 1]! : undefined;
  return {
    activeRun: { ...activeRun, completed: activeRun.state === 'done' },
    viewState: activeRun.state === 'running' ? 'incomplete' : 'final',
    reports: reports.map((report) => ({
      reportId: report.reportId,
      createdAt: report.createdAt,
      code: report.code,
      scenarioCount: report.scenarioSet.scenarios.length,
      observationCount: report.observations.length,
      coverageGapCount: report.coverageGaps.length,
      scenarioIds: report.scenarioSet.scenarios.map((scenario) => scenario.id),
    })),
    behavior: comparison?.behavior ?? null,
    performanceHistory: reports.map((report) => ({
      reportId: report.reportId,
      createdAt: report.createdAt,
      series: report.performance.map((series) => ({ ...series, summary: summarizeSeries(series) })),
    })),
    comparability: comparison && baseline && current
      ? {
          baselineReportId: baseline.reportId,
          currentReportId: current.reportId,
          status: comparison.performance.status,
          comparable: ['changed', 'uncertain', 'insufficient-samples', 'comparable'].includes(comparison.performance.status),
          reasons: [...comparison.performance.reasons],
          comparisons: comparison.performance.comparisons,
          percentChanges: comparison.performance.percentChanges,
        }
      : null,
    coverageGaps: {
      reports: reports.map((report) => ({ reportId: report.reportId, gaps: [...report.coverageGaps] })),
      comparison: comparison ? [...comparison.coverageGaps] : [],
    },
    fidelity: fidelity.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.reportId.localeCompare(right.reportId)),
    unreadable,
  };
}
