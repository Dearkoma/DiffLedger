import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';

export type EgressViolation = {
  method: string;
  target: string;
  source: 'in-process' | 'child';
};

export class EgressViolationError extends Error {
  readonly violation: EgressViolation;

  constructor(violation: EgressViolation) {
    super(`Egress blocked by DiffLedger guard (${violation.method} ${violation.target})`);
    this.name = 'EgressViolationError';
    this.violation = violation;
  }
}

export type EgressGuard = {
  violations: () => EgressViolation[];
  restore: () => void;
};

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    normalized === ''
    || normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized === '::1'
    || normalized === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }
  if (normalized.startsWith('::ffff:127.')) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

type ConnectTarget = { host?: string; port?: string | number; path?: string };

function connectTarget(args: unknown[]): ConnectTarget {
  const first = args[0];
  if (Array.isArray(first)) return connectTarget(first);
  if (typeof first === 'object' && first !== null) {
    const record = first as Record<string, unknown>;
    return {
      ...(typeof record.host === 'string'
        ? { host: record.host }
        : typeof record.hostname === 'string'
          ? { host: record.hostname }
          : {}),
      ...(typeof record.port === 'number' || typeof record.port === 'string' ? { port: record.port } : {}),
      ...(typeof record.path === 'string' ? { path: record.path } : {}),
    };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const second = args[1];
    return {
      port: first,
      ...(typeof second === 'string' ? { host: second } : {}),
    };
  }
  if (typeof first === 'string') return { path: first };
  return {};
}

export function installEgressGuard(): EgressGuard {
  const directory = mkdtempSync(join(tmpdir(), 'diffledger-egress-'));
  const logPath = join(directory, 'violations.jsonl');
  const violations: EgressViolation[] = [];
  const record = (method: string, target: string): EgressViolationError => {
    const violation: EgressViolation = { method, target, source: 'in-process' };
    violations.push(violation);
    return new EgressViolationError(violation);
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hostname = new URL(href).hostname;
    if (!isLoopbackHost(hostname)) throw record('fetch', href);
    return originalFetch(input, init);
  }) as typeof fetch;

  const originalConnect = net.Socket.prototype.connect;
  const guardConnect = function (this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (target.path === undefined && target.host !== undefined && !isLoopbackHost(target.host)) {
      throw record('net.connect', `${target.host}:${target.port ?? ''}`);
    }
    return (originalConnect as (...parameters: unknown[]) => net.Socket).apply(this, args);
  };
  net.Socket.prototype.connect = guardConnect as typeof net.Socket.prototype.connect;

  const previousNodeOptions = process.env.NODE_OPTIONS;
  const previousLogPath = process.env.DIFFLEDGER_EGRESS_LOG;
  const preloadUrl = pathToFileURL(join(import.meta.dirname, 'egress-preload.mjs')).href;
  process.env.DIFFLEDGER_EGRESS_LOG = logPath;
  process.env.NODE_OPTIONS = `${previousNodeOptions ? `${previousNodeOptions} ` : ''}--import=${preloadUrl}`;

  const collect = (): EgressViolation[] => {
    const childViolations: EgressViolation[] = [];
    if (existsSync(logPath)) {
      for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
        if (line.trim().length === 0) continue;
        try {
          childViolations.push(JSON.parse(line) as EgressViolation);
        } catch {
          childViolations.push({ method: 'unknown', target: line, source: 'child' });
        }
      }
    }
    return [...violations, ...childViolations];
  };

  return {
    violations: collect,
    restore: () => {
      globalThis.fetch = originalFetch;
      net.Socket.prototype.connect = originalConnect;
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      if (previousLogPath === undefined) delete process.env.DIFFLEDGER_EGRESS_LOG;
      else process.env.DIFFLEDGER_EGRESS_LOG = previousLogPath;
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function assertNoEgress(guard: EgressGuard): void {
  const violations = guard.violations();
  if (violations.length > 0) {
    throw new Error(`unexpected non-loopback egress: ${violations.map((item) => `${item.method} ${item.target}`).join('; ')}`);
  }
}
