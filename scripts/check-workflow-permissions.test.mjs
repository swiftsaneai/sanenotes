// Tests for scripts/check-workflow-permissions.mjs (SN-CI-009). Run: node --test scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkflow } from './check-workflow-permissions.mjs';

const allowed = { 'ci.yml': { upload: ['security-events'], publish: ['id-token'] } };
const check = (yaml) => checkWorkflow('ci.yml', yaml, allowed);

const base = (top, jobs) => `name: CI
on: [push]
${top}
jobs:
${jobs}`;

test('a read-only default and allow-listed job writes pass', () => {
  const yaml = base(
    'permissions:\n  contents: read',
    `  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  upload:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write # upload SARIF
    steps:
      - run: echo up`,
  );
  assert.deepEqual(check(yaml), []);
});

test('a missing top-level block fails', () => {
  assert.match(check(base('', '  build:\n    runs-on: x\n'))[0], /no top-level "permissions:"/);
});

for (const top of ['permissions: write-all', 'permissions: read-all', "permissions: 'write-all'"]) {
  test(`top-level "${top}" fails`, () => {
    assert.match(check(base(top, '  build:\n    runs-on: x\n'))[0], /too broad/);
  });
}

test('a write scope in the top-level block fails, block and flow style', () => {
  assert.match(check(base('permissions:\n  contents: write', '  b:\n    runs-on: x\n'))[0], /top-level grants contents: write/);
  assert.match(check(base('permissions: { contents: read, packages: write }', '  b:\n    runs-on: x\n'))[0], /packages: write/);
});

test('an empty top-level block is the narrowest default and passes', () => {
  assert.deepEqual(check(base('permissions: {}', '  b:\n    runs-on: x\n')), []);
});

test('a job write that is not allow-listed fails', () => {
  const problems = check(
    base('permissions:\n  contents: read', '  build:\n    runs-on: x\n    permissions:\n      contents: write\n'),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /job "build" grants contents: write, which is not allow-listed/);
});

test('an allow-listed job cannot take a different write scope', () => {
  const problems = check(
    base('permissions:\n  contents: read', '  upload:\n    runs-on: x\n    permissions:\n      id-token: write\n'),
  );
  assert.match(problems[0], /job "upload" grants id-token: write/);
});

test('id-token: write only where allow-listed', () => {
  const ok = base('permissions:\n  contents: read', '  publish:\n    runs-on: x\n    permissions:\n      id-token: write\n');
  assert.deepEqual(check(ok), []);
  const bad = base('permissions:\n  contents: read', '  build:\n    runs-on: x\n    permissions: { id-token: write }\n');
  assert.match(check(bad)[0], /job "build" grants id-token: write/);
});

for (const scalar of ['write-all', 'read-all']) {
  test(`a job with "permissions: ${scalar}" fails`, () => {
    const yaml = base('permissions:\n  contents: read', `  build:\n    runs-on: x\n    permissions: ${scalar}\n`);
    assert.match(check(yaml)[0], new RegExp(`job "build" sets "permissions: ${scalar}"`));
  });
}

test('a permissions key nested deeper than the job (e.g. in a step) is not taken for the job', () => {
  const yaml = base(
    'permissions:\n  contents: read',
    '  build:\n    runs-on: x\n    steps:\n      - uses: some/action@v1\n        with:\n          permissions: write-all\n',
  );
  assert.deepEqual(check(yaml), []);
});

test('the repository workflows pass', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    assert.deepEqual(checkWorkflow(f, readFileSync(join(dir, f), 'utf8')), [], f);
  }
});
