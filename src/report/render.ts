import type { ComparisonResult } from '../compare/index.ts';
import type { RunReport } from './types.ts';

function capitalize(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

export function renderReport(report: RunReport): string {
  return [
    `Report: ${report.reportId}`,
    `Created: ${report.createdAt}`,
    `Code: ${report.code.revision}${report.code.dirty ? ' (dirty)' : ''}`,
    `Scenarios: ${report.scenarioSet.scenarios.length}`,
    `Observations: ${report.observations.length}`,
    `Coverage gaps: ${report.coverageGaps.length}`,
    `Unknown: ${report.observations.filter((item) => item.state === 'unknown').length}`,
  ].join('\n');
}

export function renderComparison(result: ComparisonResult): string {
  const lines = [
    `Behavior: ${result.behavior.status}`,
    `Performance: ${result.performance.status}`,
  ];
  for (const change of result.behavior.changes) {
    lines.push(`- ${change.scenarioId}: ${change.paths.join(', ')}`);
  }
  for (const reason of [...result.behavior.reasons, ...result.performance.reasons]) lines.push(`Reason: ${reason}`);
  for (const change of result.performance.percentChanges) {
    lines.push(
      `- ${change.scenarioId}${change.service ? ` (${change.service})` : ''} ${change.metric}: ${change.baselineMean} -> ${change.currentMean} (${change.percent === null ? 'n/a' : `${change.percent.toFixed(2)}%`})`,
    );
  }
  lines.push(`Coverage gaps: ${result.coverageGaps.length}`);
  for (const gap of result.coverageGaps) lines.push(`- ${gap.kind}${gap.scenarioId ? ` ${gap.scenarioId}` : ''}: ${gap.reason}`);
  return lines.join('\n');
}

export function renderStatus(status: string): string {
  return capitalize(status.replaceAll('-', ' '));
}
