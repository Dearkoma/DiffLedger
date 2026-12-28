#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { executeLinkedAnalysis } from '../../adapters/agent-hw-monitor/index.ts';
import { compareReports } from '../compare/index.ts';
import { importHar, importOpenApi } from '../import/http.ts';
import { parseRunReport } from '../report/index.ts';
import { renderComparison, renderReport } from '../report/render.ts';
import { runCliAnalysis } from '../run/cli/index.ts';
import { runComposeAnalysis } from '../run/compose/index.ts';
import { runHttpAnalysis } from '../run/http/index.ts';
import { runKubernetesAnalysis } from '../run/kubernetes/index.ts';
import { runLibraryAnalysis } from '../run/library/index.ts';
import { parseScenarioSet } from '../scenario/index.ts';

function required(value: string | undefined, flag: string): string {
  if (!value) throw new TypeError(`${flag} is required`);
  return value;
}

function positiveInt(value: string | undefined, flag: string, fallback: number, allowZero = false): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || (allowZero ? parsed < 0 : parsed < 1)) throw new TypeError(`${flag} must be an integer`);
  return parsed;
}

const booleanFlags = new Set(['--json', '--no-metrics']);

function flags(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!flag.startsWith('--')) throw new TypeError(`unexpected argument: ${flag}`);
    if (booleanFlags.has(flag)) {
      result.set(flag.slice(2), 'true');
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new TypeError(`${flag} requires a value`);
    result.set(flag.slice(2), value);
    index += 1;
  }
  return result;
}

function flagValues(args: string[], target: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!flag.startsWith('--')) throw new TypeError(`unexpected argument: ${flag}`);
    if (booleanFlags.has(flag.slice(2))) continue;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new TypeError(`${flag} requires a value`);
    if (flag === target) values.push(value);
    index += 1;
  }
  return values;
}

function parseServices(value: string | undefined, requireUrls: boolean): Record<string, string> {
  if (!value) throw new TypeError('--services is required');
  const result: Record<string, string> = {};
  for (const item of value.split(',').map((part) => part.trim()).filter(Boolean)) {
    const separator = item.indexOf('=');
    const name = separator >= 0 ? item.slice(0, separator) : item;
    const url = separator >= 0 ? item.slice(separator + 1) : '';
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new TypeError(`invalid service name in --services: ${name}`);
    if (requireUrls && !/^https?:\/\/[^/]+/.test(url)) throw new TypeError(`service ${name} requires an http(s) URL in --services`);
    result[name] = url;
  }
  if (Object.keys(result).length === 0) throw new TypeError('--services must list at least one service');
  return result;
}

export async function run(argv: string[]): Promise<string> {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (command === 'compare') {
    const baseline = parseRunReport(readFileSync(required(options.get('baseline'), '--baseline'), 'utf8'));
    const current = parseRunReport(readFileSync(required(options.get('current'), '--current'), 'utf8'));
    const result = compareReports(baseline, current);
    return options.has('json') ? `${JSON.stringify(result, null, 2)}\n` : `${renderComparison(result)}\n`;
  }
  if (command === 'verify') {
    const reportText = readFileSync(required(options.get('report'), '--report'), 'utf8');
    const evidenceSpecs = flagValues(rest, '--evidence');
    const evidence: Record<string, string | Uint8Array> = {};
    for (const spec of evidenceSpecs) {
      const separator = spec.indexOf('=');
      const key = separator >= 0 ? spec.slice(0, separator) : spec;
      const file = separator >= 0 ? spec.slice(separator + 1) : spec;
      if (key.length === 0 || file.length === 0) throw new TypeError('--evidence must be <key>=<file> or <file>');
      if (Object.hasOwn(evidence, key)) throw new TypeError(`duplicate evidence key: ${key}`);
      evidence[key] = readFileSync(file);
    }
    const report = evidenceSpecs.length > 0 ? parseRunReport(reportText, evidence) : parseRunReport(reportText);
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} is valid.\n`;
  }
  if (command === 'render') {
    const report = parseRunReport(readFileSync(required(options.get('report'), '--report'), 'utf8'));
    return `${renderReport(report)}\n`;
  }
  if (command === 'import-openapi' || command === 'import-har') {
    const source = readFileSync(required(options.get('input'), '--input'), 'utf8');
    const scenarioSet = command === 'import-openapi' ? importOpenApi(source) : importHar(source);
    writeFileSync(required(options.get('output'), '--output'), `${JSON.stringify(scenarioSet, null, 2)}\n`);
    return `Imported ${scenarioSet.scenarios.length} scenarios.\n`;
  }
  if (command === 'run-http') {
    const report = await runHttpAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      baseUrl: required(options.get('base-url'), '--base-url'),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      ...(options.get('command') ? { command: options.get('command')! } : {}),
      ...(options.get('variant') ? { env: { VARIANT: options.get('variant')! } } : {}),
      ...(options.get('warmup') !== undefined ? { warmup: positiveInt(options.get('warmup'), '--warmup', 1, true) } : {}),
      ...(options.get('samples') !== undefined ? { samples: positiveInt(options.get('samples'), '--samples', 5) } : {}),
      ...(options.get('ready-path') ? { readyPath: options.get('ready-path')! } : {}),
      ...(options.get('timeout-ms') !== undefined ? { timeoutMs: positiveInt(options.get('timeout-ms'), '--timeout-ms', 10_000) } : {}),
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (command === 'run-cli') {
    const report = await runCliAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      ...(options.get('variant') ? { env: { VARIANT: options.get('variant')! } } : {}),
      ...(options.get('warmup') !== undefined ? { warmup: positiveInt(options.get('warmup'), '--warmup', 1, true) } : {}),
      ...(options.get('samples') !== undefined ? { samples: positiveInt(options.get('samples'), '--samples', 5) } : {}),
      ...(options.get('timeout-ms') !== undefined ? { timeoutMs: positiveInt(options.get('timeout-ms'), '--timeout-ms', 30_000) } : {}),
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (command === 'run-library') {
    const report = await runLibraryAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      ...(options.get('variant') ? { env: { VARIANT: options.get('variant')! } } : {}),
      warmup: positiveInt(options.get('warmup'), '--warmup', 1, true),
      samples: positiveInt(options.get('samples'), '--samples', 5),
      language: (options.get('language') ?? 'node') as 'node' | 'python' | 'java' | 'go',
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (command === 'run-compose') {
    const report = await runComposeAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      composeFile: required(options.get('compose-file'), '--compose-file'),
      services: parseServices(options.get('services'), true),
      ...(options.get('variant') ? { env: { VARIANT: options.get('variant')! } } : {}),
      warmup: positiveInt(options.get('warmup'), '--warmup', 1, true),
      samples: positiveInt(options.get('samples'), '--samples', 5),
      ...(options.has('no-metrics') ? { collectMetrics: false } : {}),
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (command === 'run-linked') {
    const result = await executeLinkedAnalysis({
      dataDir: options.get('data-dir') ?? join(homedir(), '.diffledger', 'workbench'),
      recordPath: required(options.get('record'), '--record'),
      scenarioFile: required(options.get('scenario'), '--scenario'),
      ...(options.get('link-dir') ? { linkDir: options.get('link-dir')! } : {}),
      ...(options.get('warmup') !== undefined ? { warmup: positiveInt(options.get('warmup'), '--warmup', 0, true) } : {}),
      ...(options.get('samples') !== undefined ? { samples: positiveInt(options.get('samples'), '--samples', 1) } : {}),
      ...(options.get('variant') ? { variant: options.get('variant')! } : {}),
      ...(options.get('timeout-ms') !== undefined ? { timeoutMs: positiveInt(options.get('timeout-ms'), '--timeout-ms', 30_000) } : {}),
    });
    if (options.has('json')) return `${JSON.stringify({ link: result.link, report: result.report, reportPath: result.reportPath }, null, 2)}\n`;
    return `Linked analysis for call ${result.link.callId}: ${result.link.status}, report ${result.report.reportId} written to ${result.reportPath}.\n`;
  }
  if (command === 'run-kubernetes') {
    const report = await runKubernetesAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      manifest: required(options.get('manifest'), '--manifest'),
      services: parseServices(options.get('services'), false),
      warmup: positiveInt(options.get('warmup'), '--warmup', 1, true),
      samples: positiveInt(options.get('samples'), '--samples', 5),
      ...(options.has('no-metrics') ? { collectMetrics: false } : {}),
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (!command) return 'usage: diffledger <compare|verify|render|import-openapi|import-har|run-http|run-cli|run-library|run-linked|run-compose|run-kubernetes> [options]\n';
  throw new TypeError(`unknown command: ${command}`);
}

try {
  process.stdout.write(await run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`diffledger: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
