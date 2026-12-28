import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { arch, cpus, totalmem } from 'node:os';
import { basename, join } from 'node:path';
import { sha256Canonical } from '../report/canonical.ts';
import type { CodeState, EnvironmentFingerprint } from '../report/types.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const toolCommands: Record<string, { command: string; args: string[] }> = {
  node: { command: process.execPath, args: ['--version'] },
  python: { command: process.env.PYTHON ?? 'python', args: ['--version'] },
  java: { command: process.env.JAVA ?? 'java', args: ['-version'] },
  go: { command: process.env.GO ?? 'go', args: ['version'] },
  docker: { command: 'docker', args: ['--version'] },
  'docker-compose': { command: 'docker', args: ['compose', 'version'] },
  kubectl: { command: 'kubectl', args: ['version', '--client'] },
};

const toolchainCache = new Map<string, string>();

function normalizeCommand(command: string): string {
  const base = basename(command).toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
  if (base === 'python3' || base === 'py') return 'python';
  if (base === 'nodejs') return 'node';
  if (base === 'docker-compose') return 'docker-compose';
  return base;
}

export function detectToolchain(name: string): string {
  const key = normalizeCommand(name);
  if (key === 'node') return process.version;
  const cached = toolchainCache.get(key);
  if (cached !== undefined) return cached;
  const spec = toolCommands[key];
  if (!spec) return 'unavailable';
  const result = spawnSync(spec.command, spec.args, {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const version = result.error || result.status !== 0 || !output ? 'unavailable' : output;
  toolchainCache.set(key, version);
  return version;
}

export function detectToolchains(names: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of names) {
    const key = normalizeCommand(name);
    if (!specOrNode(key)) continue;
    result[key] = detectToolchain(key);
  }
  return result;
}

function specOrNode(key: string): boolean {
  return key === 'node' || Object.hasOwn(toolCommands, key);
}

export function toolchainsForCommands(commands: string[]): Record<string, string> {
  return detectToolchains(commands.map((command) => {
    const first = command.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '') ?? '';
    return normalizeCommand(first);
  }));
}

export type EnvironmentOptions = {
  toolchains?: Record<string, string>;
  resourceLimits?: Record<string, string | number>;
};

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

export function currentEnvironment(
  _cwd: string,
  measurement: Record<string, unknown>,
  datasetHash: string,
  options: EnvironmentOptions = {},
): EnvironmentFingerprint {
  const toolchains = options.toolchains && Object.keys(options.toolchains).length > 0
    ? options.toolchains
    : { node: process.version };
  return {
    os: process.platform,
    arch: arch(),
    runtime: `node ${process.version}`,
    cpuModel: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    memoryBytes: totalmem(),
    resourceLimits: options.resourceLimits ?? {},
    toolchains,
    datasetHash,
    measurementHash: sha256Canonical(measurement),
  };
}
