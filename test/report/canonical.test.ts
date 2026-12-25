import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalize, sha256Canonical } from '../../src/report/canonical.ts';

test('canonical JSON sorts object keys but preserves array order', () => {
  assert.equal(canonicalize({ b: [2, true], a: 1 }), '{"a":1,"b":[2,true]}');
});

test('report hash binds the exact canonical content', () => {
  const value = { b: [2, true], a: 1 };
  const expected = createHash('sha256').update('{"a":1,"b":[2,true]}').digest('hex');
  assert.equal(sha256Canonical(value), expected);
  assert.notEqual(sha256Canonical({ ...value, a: 2 }), expected);
});

test('canonical JSON rejects values JSON cannot faithfully represent', () => {
  assert.throws(() => canonicalize({ value: Number.NaN }), /finite number/);
  assert.throws(() => canonicalize({ value: undefined }), /unsupported value/);
});
