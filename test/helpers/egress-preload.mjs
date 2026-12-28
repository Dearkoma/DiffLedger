import { appendFileSync } from 'node:fs';
import net from 'node:net';

const logPath = process.env.DIFFLEDGER_EGRESS_LOG;

function isLoopbackHost(host) {
  const normalized = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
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

function violation(method, target) {
  const record = { method, target, source: 'child' };
  if (logPath) {
    try {
      appendFileSync(logPath, `${JSON.stringify(record)}\n`);
    } catch {
      // The parent test process still sees the thrown error.
    }
  }
  const error = new Error(`Egress blocked by DiffLedger guard (${method} ${target})`);
  error.code = 'ERR_EGRESS_BLOCKED';
  return error;
}

function connectTarget(args) {
  const first = args[0];
  if (Array.isArray(first)) return connectTarget(first);
  if (typeof first === 'object' && first !== null) {
    return {
      ...(typeof first.host === 'string' ? { host: first.host } : typeof first.hostname === 'string' ? { host: first.hostname } : {}),
      ...(typeof first.port === 'number' || typeof first.port === 'string' ? { port: first.port } : {}),
      ...(typeof first.path === 'string' ? { path: first.path } : {}),
    };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return {
      port: first,
      ...(typeof args[1] === 'string' ? { host: args[1] } : {}),
    };
  }
  if (typeof first === 'string') return { path: first };
  return {};
}

const originalFetch = globalThis.fetch;
if (typeof originalFetch === 'function') {
  globalThis.fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hostname = new URL(href).hostname;
    if (!isLoopbackHost(hostname)) throw violation('fetch', href);
    return originalFetch(input, init);
  };
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  const target = connectTarget(args);
  if (target.path === undefined && target.host !== undefined && !isLoopbackHost(target.host)) {
    throw violation('net.connect', `${target.host}:${target.port ?? ''}`);
  }
  return originalConnect.apply(this, args);
};
