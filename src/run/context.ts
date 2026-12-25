import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { arch, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { sha256Canonical } from '../report/canonical.ts';
import type { CodeState, EnvironmentFingerprint } from '../report/types.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

export function currentCodeState(cwd: string): CodeState {
  let revision = `directory:${sha256Canonical(cwd)}`;
  let dirty = false;
  try {
    revision = git(cwd, ['rev-parse', 'HEAD']);
    dirty = git(cwd, ['status', '--porcelain']).length > 0;
  } catch {
    revision = `directory:${sha256Canonical(cwd)}`;
  }
  const lock = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']
    .map((name) => join(cwd, name))
    .find((path) => existsSync(path));
  const dependenciesHash = lock
    ? createHash('sha256').update(readFileSync(lock)).digest('hex')
    : sha256Canonical({ runtime: 'unspecified' });
  return { revision, dirty, dependenciesHash };
}

export function currentEnvironment(cwd: string, measurement: Record<string, unknown>, datasetHash: string): EnvironmentFingerprint {
  return {
    os: process.platform,
    arch: arch(),
    runtime: process.version,
    cpuModel: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
    resourceLimits: { cwd },
    datasetHash,
    measurementHash: sha256Canonical(measurement),
  };
}
