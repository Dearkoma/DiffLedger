import { sha256Canonical } from '../report/canonical.ts';
import { assertAllowedKeys, assertRecord, requiredString } from '../report/validation.ts';

export type TargetKind = 'http' | 'cli' | 'library' | 'compose' | 'kubernetes';

export type NormalizationRule =
  | { type: 'remove-json-pointer'; path: string }
  | { type: 'number-tolerance'; path: string; absolute: number }
  | { type: 'normalize-line-endings' };

export type RepeatPolicy = { warmup: number; samples: number };

export type ObservationRequirement = { sideEffects?: boolean; resources?: boolean };

export type Scenario = {
  id: string;
  target: TargetKind;
  input: unknown;
  normalization: NormalizationRule[];
  repeat?: RepeatPolicy;
  observe?: ObservationRequirement;
};

export type ScenarioSet = {
  schemaVersion: 1;
  hash: string;
  scenarios: Scenario[];
};

const targets: readonly TargetKind[] = ['http', 'cli', 'library', 'compose', 'kubernetes'];

function normalizationRule(value: unknown, label: string): NormalizationRule {
  assertRecord(value, label);
  const type = requiredString(value, 'type', label);
  if (type === 'normalize-line-endings') {
    assertAllowedKeys(value, ['type'], label);
    return { type };
  }
  if (type === 'remove-json-pointer') {
    assertAllowedKeys(value, ['type', 'path'], label);
    const path = requiredString(value, 'path', label);
    if (!path.startsWith('/')) throw new TypeError(`${label}.path must be a JSON Pointer`);
    return { type, path };
  }
  if (type === 'number-tolerance') {
    assertAllowedKeys(value, ['type', 'path', 'absolute'], label);
    const path = requiredString(value, 'path', label);
    const absolute = value.absolute;
    if (!path.startsWith('/')) throw new TypeError(`${label}.path must be a JSON Pointer`);
    if (typeof absolute !== 'number' || !Number.isFinite(absolute) || absolute < 0) {
      throw new TypeError(`${label}.absolute must be a non-negative finite number`);
    }
    return { type, path, absolute };
  }
  throw new TypeError(`${label} has unsupported normalization rule "${type}"`);
}

export function validateScenarioSet(value: unknown): ScenarioSet {
  assertRecord(value, 'scenario set');
  assertAllowedKeys(value, ['schemaVersion', 'scenarios', 'hash'], 'scenario set');
  if (value.schemaVersion !== 1) throw new TypeError('scenario set.schemaVersion must be 1');
  if (!Array.isArray(value.scenarios) || value.scenarios.length === 0) {
    throw new TypeError('scenario set.scenarios must be a non-empty array');
  }
  const ids = new Set<string>();
  const scenarios = value.scenarios.map((input, index): Scenario => {
    const label = `scenario[${index}]`;
    assertRecord(input, label);
    assertAllowedKeys(input, ['id', 'target', 'input', 'normalization', 'repeat', 'observe'], label);
    const id = requiredString(input, 'id', label);
    if (ids.has(id)) throw new TypeError('scenario ids must be unique');
    ids.add(id);
    const target = requiredString(input, 'target', label) as TargetKind;
    if (!targets.includes(target)) throw new TypeError(`${label}.target is unsupported`);
    if (!Object.hasOwn(input, 'input')) throw new TypeError(`${label}.input is required`);
    const rawNormalization = input.normalization ?? [];
    if (!Array.isArray(rawNormalization)) throw new TypeError(`${label}.normalization must be an array`);
    const normalization = rawNormalization.map((rule: unknown, ruleIndex: number) =>
      normalizationRule(rule, `${label}.normalization[${ruleIndex}]`),
    );
    let repeat: RepeatPolicy | undefined;
    if (input.repeat !== undefined) {
      assertRecord(input.repeat, `${label}.repeat`);
      assertAllowedKeys(input.repeat, ['warmup', 'samples'], `${label}.repeat`);
      const warmup = input.repeat.warmup;
      const samples = input.repeat.samples;
      if (!Number.isInteger(warmup) || (warmup as number) < 0) throw new TypeError(`${label}.repeat.warmup must be a non-negative integer`);
      if (!Number.isInteger(samples) || (samples as number) < 1) throw new TypeError(`${label}.repeat.samples must be a positive integer`);
      repeat = { warmup: warmup as number, samples: samples as number };
    }
    let observe: ObservationRequirement | undefined;
    if (input.observe !== undefined) {
      assertRecord(input.observe, `${label}.observe`);
      assertAllowedKeys(input.observe, ['sideEffects', 'resources'], `${label}.observe`);
      observe = {};
      for (const key of ['sideEffects', 'resources'] as const) {
        const value = input.observe[key];
        if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`${label}.observe.${key} must be a boolean`);
        if (typeof value === 'boolean') observe[key] = value;
      }
    }
    return {
      id,
      target,
      input: structuredClone(input.input),
      normalization,
      ...(repeat ? { repeat } : {}),
      ...(observe ? { observe } : {}),
    };
  });
  const hash = sha256Canonical({ schemaVersion: 1, scenarios });
  if (value.hash !== undefined && value.hash !== hash) {
    throw new TypeError('scenario set.hash does not match scenarios');
  }
  return { schemaVersion: 1, hash, scenarios };
}

export function parseScenarioSet(text: string): ScenarioSet {
  try {
    return validateScenarioSet(JSON.parse(text));
  } catch (error) {
    throw new TypeError(`invalid scenario set: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function scenarioIdentity(scenario: Scenario): { inputHash: string; normalizationHash: string } {
  return {
    inputHash: sha256Canonical(scenario.input),
    normalizationHash: sha256Canonical(scenario.normalization),
  };
}

export function resolveScenarioRepeat(
  scenario: Scenario,
  override: { warmup?: number; samples?: number } = {},
): { warmup: number; samples: number; source: 'override' | 'scenario' | 'default' } {
  if (override.warmup !== undefined || override.samples !== undefined) {
    return {
      warmup: override.warmup ?? scenario.repeat?.warmup ?? 1,
      samples: override.samples ?? scenario.repeat?.samples ?? 5,
      source: 'override',
    };
  }
  if (scenario.repeat) return { ...scenario.repeat, source: 'scenario' };
  return { warmup: 1, samples: 5, source: 'default' };
}

export function scenarioObservation(scenario: Scenario): { sideEffects: boolean; resources: boolean } {
  return {
    sideEffects: scenario.observe?.sideEffects ?? true,
    resources: scenario.observe?.resources ?? true,
  };
}
