import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type HardwareCallRecord = {
  id: string;
  cwd: string;
  platform: string;
  toolName: string;
  projectHash: string;
  startedAt: string;
  endedAt: string;
};

export type HardwareLink = {
  callId: string;
  recordPath: string;
  cwd: string;
  projectHash: string;
  createdAt: string;
  status: 'requested';
};

export function readHardwareCallRecord(recordPath: string): HardwareCallRecord {
  const value = JSON.parse(readFileSync(recordPath, 'utf8')) as Partial<HardwareCallRecord>;
  for (const key of ['id', 'cwd', 'platform', 'toolName', 'projectHash', 'startedAt', 'endedAt'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) throw new TypeError(`hardware call record.${key} is required`);
  }
  return value as HardwareCallRecord;
}

export function requestLinkedAnalysis(dataDir: string, recordPath: string, now: Date = new Date()): HardwareLink {
  const record = readHardwareCallRecord(recordPath);
  const directory = join(resolve(dataDir), 'hardware-links');
  mkdirSync(directory, { recursive: true });
  const link: HardwareLink = {
    callId: record.id,
    recordPath: resolve(recordPath),
    cwd: record.cwd,
    projectHash: record.projectHash,
    createdAt: now.toISOString(),
    status: 'requested',
  };
  writeFileSync(join(directory, `${record.id}.json`), `${JSON.stringify(link, null, 2)}\n`);
  return link;
}
