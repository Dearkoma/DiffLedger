#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { compareReports } from '../compare/index.ts';
import { importHar, importOpenApi } from '../import/http.ts';
import { parseRunReport } from '../report/index.ts';
import { renderComparison, renderReport } from '../report/render.ts';
import { runCliAnalysis } from '../run/cli/index.ts';
import { runHttpAnalysis } from '../run/http/index.ts';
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

function flags(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (!flag.startsWith('--')) throw new TypeError(`unexpected argument: ${flag}`);
    const value = args[index + 1];
    if (flag === '--json') {
      result.set('json', 'true');
      continue;
    }
    if (!value || value.startsWith('--')) throw new TypeError(`${flag} requires a value`);
    result.set(flag.slice(2), value);
    index += 1;
  }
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
  if (command === 'verify' || command === 'render') {
    const report = parseRunReport(readFileSync(required(options.get('report'), '--report'), 'utf8'));
    if (command === 'verify') return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} is valid.\n`;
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
      warmup: positiveInt(options.get('warmup'), '--warmup', 1, true),
      samples: positiveInt(options.get('samples'), '--samples', 5),
    });
    return options.has('json') ? `${JSON.stringify(report, null, 2)}\n` : `Report ${report.reportId} written.\n`;
  }
  if (command === 'run-cli') {
    const report = await runCliAnalysis({
      scenarioSet: parseScenarioSet(readFileSync(required(options.get('scenario'), '--scenario'), 'utf8')),
      cwd: options.get('cwd') ?? process.cwd(),
      out: required(options.get('out'), '--out'),
      ...(options.get('variant') ? { env: { VARIANT: options.get('variant')! } } : {}),
      warmup: positiveInt(options.get('warmup'), '--warmup', 1, true),
      samples: positiveInt(options.get('samples'), '--samples', 5),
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
  if (!command) return 'usage: impactdiff <compare|verify|render|import-openapi|import-har|run-http|run-cli|run-library> [options]\n';
  throw new TypeError(`unknown command: ${command}`);
}

try {
  process.stdout.write(await run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`impactdiff: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
