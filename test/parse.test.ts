import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFlags } from '../src/cli/parse.ts';

test('parseFlags: boolean フラグは次の positional 引数を消費しない', () => {
  const { args, flags } = parseFlags(['--force', '1']);
  assert.deepEqual(args, ['1']);
  assert.equal(flags.get('force'), 'true');
});

test('parseFlags: 値を取るフラグ（--session）は次引数を値として消費する', () => {
  const { args, flags } = parseFlags(['--session', 'abc', '1']);
  assert.deepEqual(args, ['1']);
  assert.equal(flags.get('session'), 'abc');
});

test('parseFlags: positional の後の boolean フラグ', () => {
  const { args, flags } = parseFlags(['123', '--force']);
  assert.deepEqual(args, ['123']);
  assert.equal(flags.get('force'), 'true');
});

test('parseFlags: --session の直後にフラグが来た場合は boolean 扱い', () => {
  const { args, flags } = parseFlags(['--session', '--force']);
  assert.deepEqual(args, []);
  assert.equal(flags.get('session'), 'true');
  assert.equal(flags.get('force'), 'true');
});

test('parseFlags: フラグなし', () => {
  const { args, flags } = parseFlags(['sync', '5146']);
  assert.deepEqual(args, ['sync', '5146']);
  assert.equal(flags.size, 0);
});
