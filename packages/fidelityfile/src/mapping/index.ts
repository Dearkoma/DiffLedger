import { canonicalize } from '../report/canonical.ts';
import type { EventKind, MappingProfile, MappingRule, ValueType } from '../report/types.ts';

export const EVENT_KINDS: readonly EventKind[] = ['preserved', 'removed', 'degraded', 'flattened', 'approximated', 'opaque', 'unknown'];
export const VALUE_TYPES: readonly ValueType[] = ['string', 'number', 'boolean', 'json'];

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function assertKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new TypeError(`${label} has unsupported field ${key}`);
}

export function validateProfile(value: unknown): MappingProfile {
  const profile = record(value, 'mapping profile');
  assertKeys(profile, ['schemaVersion', 'id', 'sourceFormat', 'targetFormat', 'version', 'rules'], 'mapping profile');
  if (profile.schemaVersion !== 1) throw new TypeError('mapping profile.schemaVersion must be 1');
  for (const key of ['id', 'sourceFormat', 'targetFormat', 'version']) {
    if (typeof profile[key] !== 'string' || (profile[key] as string).length === 0) throw new TypeError(`mapping profile.${key} must be a non-empty string`);
  }
  if (!Array.isArray(profile.rules)) throw new TypeError('mapping profile.rules must be an array');
  const sources = new Set<string>();
  const targets = new Set<string>();
  const rules = profile.rules.map((input, index): MappingRule => {
    const label = `mapping profile.rules[${index}]`;
    const rule = record(input, label);
    assertKeys(rule, ['source', 'disposition', 'target', 'valueType', 'detail'], label);
    if (typeof rule.source !== 'string' || !rule.source.startsWith('/')) throw new TypeError(`${label}.source must be a JSON pointer`);
    if (sources.has(rule.source)) throw new TypeError(`${label}.source is duplicated`);
    sources.add(rule.source);
    if (typeof rule.disposition !== 'string' || !EVENT_KINDS.includes(rule.disposition as EventKind)) {
      throw new TypeError(`${label}.disposition is unsupported`);
    }
    if (rule.target !== undefined) {
      if (typeof rule.target !== 'string' || rule.target.length === 0) throw new TypeError(`${label}.target must be a non-empty string`);
      if (targets.has(rule.target)) throw new TypeError(`${label}.target is duplicated`);
      targets.add(rule.target);
    }
    if (rule.valueType !== undefined && !VALUE_TYPES.includes(rule.valueType as ValueType)) {
      throw new TypeError(`${label}.valueType is unsupported`);
    }
    if (rule.detail !== undefined && typeof rule.detail !== 'string') throw new TypeError(`${label}.detail must be a string`);
    return {
      source: rule.source,
      disposition: rule.disposition as EventKind,
      ...(rule.target !== undefined ? { target: rule.target as string } : {}),
      ...(rule.valueType !== undefined ? { valueType: rule.valueType as ValueType } : {}),
      ...(rule.detail !== undefined ? { detail: rule.detail as string } : {}),
    };
  });
  return {
    schemaVersion: 1,
    id: profile.id as string,
    sourceFormat: profile.sourceFormat as string,
    targetFormat: profile.targetFormat as string,
    version: profile.version as string,
    rules,
  };
}

export function profileEquals(left: MappingProfile, right: MappingProfile): boolean {
  return canonicalize(validateProfile(left)) === canonicalize(validateProfile(right));
}

export function parseProfile(text: string): MappingProfile {
  try {
    return validateProfile(JSON.parse(text));
  } catch (error) {
    throw new TypeError(`invalid mapping profile: ${error instanceof Error ? error.message : String(error)}`);
  }
}
