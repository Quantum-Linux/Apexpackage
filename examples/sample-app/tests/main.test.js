// Development-only test file: excluded from the production package.
import test from 'node:test';
import assert from 'node:assert';
import { greet } from '../src/lib/greeter.js';

test('greeter greets', () => {
  assert.match(greet('APEX'), /^Hello, APEX!/);
});
