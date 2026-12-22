import { test } from 'node:test';
import assert from 'node:assert';
import { loadConfig } from '../src/utils/config.js';

const KNOWN = ['leetcode-ide-dev-jwt-secret-key-2026', 'your-jwt-secret-key-here', '', undefined];

test('production never signs with a secret that is public', () => {
  for (const JWT_SECRET of KNOWN) {
    const [one, two] = [1, 2].map(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET }).jwtSecret);
    assert.ok(one.length >= 64);
    assert.ok(!KNOWN.includes(one));
    assert.notStrictEqual(one, two);
  }
});

test('production uses its own secret, development needs none', () => {
  assert.strictEqual(loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'an-own-secret' }).jwtSecret, 'an-own-secret');
  assert.strictEqual(loadConfig({}).jwtSecret, KNOWN[0]);
});
