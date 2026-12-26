import { sha256Canonical } from '../report/canonical.ts';
import { assertAllowedKeys, assertRecord, requiredString } from '../report/validation.ts';

export type TargetKind = 'http' | 'cli' | 'library' | 'compose' | 'kubernetes';

export type NormalizationRule =
  | { type: 'remove-json-pointer'; path: string }
  | { type: 'number-tolerance'; path: string; absolute: number }
  | { type: 'normalize-line-endings' };

export type Scenario = {
  id: string;
  target: TargetKind;
  input: unknown;
  normalization: NormalizationRule[];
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
    assertAllowedKeys(input, ['id', 'target', 'input', 'normalization'], label);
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
    return { id, target, input: structuredClone(input.input), normalization };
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
