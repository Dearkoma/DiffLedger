import assert from 'node:assert/strict';
import test from 'node:test';
import { parseScenarioSet, validateScenarioSet } from '../../src/scenario/index.ts';

type MutableScenarioInput = {
  schemaVersion: number;
  scenarios: Array<{
    id: string;
    target: string;
    input: Record<string, string>;
    normalization: Array<Record<string, unknown>>;
  }>;
};

function validScenario(): MutableScenarioInput {
  return {
    schemaVersion: 1,
    scenarios: [
      {
        id: 'get-user',
        target: 'http',
        input: { method: 'GET', path: '/users/1' },
        normalization: [{ type: 'remove-json-pointer', path: '/createdAt' }],
      },
    ],
  };
}

test('equivalent scenario objects produce the same replay hash', () => {
  const first = validateScenarioSet(validScenario());
  const second = parseScenarioSet(JSON.stringify(validScenario()));
  assert.equal(first.hash, second.hash);
  assert.deepEqual(first.scenarios, second.scenarios);
});

test('normalization rules are part of scenario identity', () => {
  const value = validScenario();
  const withoutRules = validScenario();
  withoutRules.scenarios[0]!.normalization = [];
  assert.notEqual(validateScenarioSet(value).hash, validateScenarioSet(withoutRules).hash);
});

test('exported scenario sets round-trip and reject a mismatched stored hash', () => {
  const exported = validateScenarioSet(validScenario());
  assert.deepEqual(parseScenarioSet(JSON.stringify(exported)), exported);
  const tampered = { ...exported, hash: '0'.repeat(64) };
  assert.throws(() => validateScenarioSet(tampered), /hash does not match/);
});

test('scenario repeat policy and observation requirements export and round-trip', () => {
  const value = validScenario();
  const scenario = value.scenarios[0]! as Record<string, unknown>;
  scenario.repeat = { warmup: 2, samples: 4 };
  scenario.observe = { sideEffects: true, resources: false };
  const validated = validateScenarioSet(value);
  assert.deepEqual(validated.scenarios[0]?.repeat, { warmup: 2, samples: 4 });
  assert.deepEqual(validated.scenarios[0]?.observe, { sideEffects: true, resources: false });
  const roundTrip = parseScenarioSet(JSON.stringify(validated));
  assert.deepEqual(roundTrip, validated);

  const badRepeat = validScenario();
  (badRepeat.scenarios[0] as Record<string, unknown>).repeat = { warmup: -1, samples: 0 };
  assert.throws(() => validateScenarioSet(badRepeat), /repeat/);
  const badObserve = validScenario();
  (badObserve.scenarios[0] as Record<string, unknown>).observe = { sideEffects: 'yes' };
  assert.throws(() => validateScenarioSet(badObserve), /observe/);
});

test('scenario input rejects duplicate ids, missing input and unknown rules', () => {
  const duplicate = validScenario();
  duplicate.scenarios.push(duplicate.scenarios[0]!);
  assert.throws(() => validateScenarioSet(duplicate), /unique/);

  const missing = validScenario();
  delete (missing.scenarios[0] as { input?: unknown }).input;
  assert.throws(() => validateScenarioSet(missing), /input/);

  const unknownRule = validScenario();
  unknownRule.scenarios[0]!.normalization = [{ type: 'silently-ignore-everything' }];
  assert.throws(() => validateScenarioSet(unknownRule), /normalization/);
});
