import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { runCliAnalysis } from '../../src/run/cli/index.ts';
import { parseScenarioSet } from '../../src/scenario/index.ts';
import type { HardwareLinkRef, RunReport } from '../../src/report/types.ts';

export type HardwareCallRecord = {
  id: string;
  cwd: string;
  platform: string;
  toolName: string;
  projectHash: string;
  startedAt: string;
  endedAt: string;
};

export type HardwareLinkStatus = 'requested' | 'running' | 'done' | 'error';

export type HardwareLink = {
  callId: string;
  recordPath: string;
  cwd: string;
  projectHash: string;
  createdAt: string;
  updatedAt: string;
  status: HardwareLinkStatus;
  reportId?: string;
  reportPath?: string;
  reportHash?: string;
  error?: string;
};

export type LinkedAnalysisOptions = {
  dataDir: string;
  recordPath: string;
  scenarioFile: string;
  linkDir?: string;
  warmup?: number;
  samples?: number;
  variant?: string;
  timeoutMs?: number;
  now?: () => Date;
};

export type LinkedAnalysisResult = {
  link: HardwareLink;
  report: RunReport;
  reportPath: string;
};

const LINK_STATUSES: readonly HardwareLinkStatus[] = ['requested', 'running', 'done', 'error'];

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} is required`);
  return value;
}

function optionalString(value: unknown, label: string): void {
  if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

export function readHardwareCallRecord(recordPath: string): HardwareCallRecord {
  if (typeof recordPath !== 'string' || recordPath.length === 0) throw new TypeError('hardware call record path is required');
  const value = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<HardwareCallRecord>;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('hardware call record must be an object');
  for (const key of ['id', 'cwd', 'platform', 'toolName', 'projectHash', 'startedAt', 'endedAt'] as const) {
    nonEmpty(value[key], `hardware call record.${key}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(value.id!) || value.id!.includes('..')) {
    throw new TypeError('hardware call record.id contains unsupported characters');
  }
  return value as HardwareCallRecord;
}

export function hardwareLinkPath(linkDir: string, callId: string): string {
  return join(resolve(linkDir), `${callId}.json`);
}

export function readHardwareLink(linkDir: string, callId: string): HardwareLink | null {
  if (typeof callId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(callId) || callId.includes('..')) return null;
  const path = hardwareLinkPath(linkDir, callId);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<HardwareLink>;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    if (value.callId !== callId) return null;
    if (typeof value.status !== 'string' || !LINK_STATUSES.includes(value.status as HardwareLinkStatus)) return null;
    for (const key of ['recordPath', 'cwd', 'projectHash', 'createdAt', 'updatedAt'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).length === 0) return null;
    }
    optionalString(value.reportId, 'hardware link.reportId');
    optionalString(value.reportPath, 'hardware link.reportPath');
    optionalString(value.reportHash, 'hardware link.reportHash');
    optionalString(value.error, 'hardware link.error');
    return value as HardwareLink;
  } catch {
    return null;
  }
}

export function requestLinkedAnalysis(dataDir: string, recordPath: string, now: Date = new Date()): HardwareLink {
  const record = readHardwareCallRecord(recordPath);
  const directory = join(resolve(dataDir), 'hardware-links');
  mkdirSync(directory, { recursive: true });
  const timestamp = now.toISOString();
  const link: HardwareLink = {
    callId: record.id,
    recordPath: resolve(recordPath),
    cwd: resolve(record.cwd),
    projectHash: record.projectHash,
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'requested',
  };
  writeFileSync(hardwareLinkPath(directory, record.id), `${JSON.stringify(link, null, 2)}\n`);
  return link;
}

export async function executeLinkedAnalysis(options: LinkedAnalysisOptions): Promise<LinkedAnalysisResult> {
  if (typeof options !== 'object' || options === null) throw new TypeError('linked analysis options are required');
  nonEmpty(options.dataDir, 'dataDir');
  nonEmpty(options.recordPath, 'recordPath');
  nonEmpty(options.scenarioFile, 'scenarioFile');
  if (options.warmup !== undefined && (!Number.isInteger(options.warmup) || options.warmup < 0)) {
    throw new TypeError('warmup must be a non-negative integer');
  }
  if (options.samples !== undefined && (!Number.isInteger(options.samples) || options.samples < 1)) {
    throw new TypeError('samples must be a positive integer');
  }
  if (options.timeoutMs !== undefined && (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1)) {
    throw new TypeError('timeoutMs must be a positive integer');
  }
  if (options.variant !== undefined && (typeof options.variant !== 'string' || options.variant.length === 0)) {
    throw new TypeError('variant must be a non-empty string');
  }
  const recordPath = resolve(options.recordPath);
  const record = readHardwareCallRecord(recordPath);
  const projectCwd = resolve(record.cwd);
  if (!existsSync(projectCwd) || !statSync(projectCwd).isDirectory()) {
    throw new TypeError(`hardware call project directory does not exist: ${projectCwd}`);
  }
  const dataDir = resolve(options.dataDir);
  const linkDir = resolve(options.linkDir ?? join(dataDir, 'hardware-links'));
  const reportsDir = join(dataDir, 'reports');
  const timestamp = (): string => (options.now ? options.now() : new Date()).toISOString();
  const existing = readHardwareLink(linkDir, record.id);
  const createdAt = existing?.createdAt ?? timestamp();
  const writeLink = (extra: Pick<HardwareLink, 'status'> & Partial<HardwareLink>): HardwareLink => {
    const link: HardwareLink = {
      callId: record.id,
      recordPath,
      cwd: projectCwd,
      projectHash: record.projectHash,
      createdAt,
      updatedAt: timestamp(),
      ...extra,
    };
    mkdirSync(linkDir, { recursive: true });
    writeFileSync(hardwareLinkPath(linkDir, record.id), `${JSON.stringify(link, null, 2)}\n`);
    return link;
  };
  writeLink({ status: 'running' });
  const hardwareLink: HardwareLinkRef = { callId: record.id, recordPath, projectHash: record.projectHash };
  const reportPath = join(reportsDir, `linked-${record.id}-${Date.now()}-${randomUUID()}.json`);
  try {
    const scenarioPath = isAbsolute(options.scenarioFile) ? options.scenarioFile : resolve(projectCwd, options.scenarioFile);
    const scenarioSet = parseScenarioSet(readFileSync(scenarioPath, 'utf8'));
    const report = await runCliAnalysis({
      scenarioSet,
      cwd: projectCwd,
      out: reportPath,
      hardwareLink,
      ...(options.warmup !== undefined ? { warmup: options.warmup } : {}),
      ...(options.samples !== undefined ? { samples: options.samples } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.variant !== undefined ? { env: { VARIANT: options.variant } } : {}),
    });
    const link = writeLink({ status: 'done', reportId: report.reportId, reportPath, reportHash: report.integrity.reportHash });
    return { link, report, reportPath };
  } catch (error) {
    writeLink({ status: 'error', error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
