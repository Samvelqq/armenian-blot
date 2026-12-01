'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const atomicWriteJson = require('../lib/atomic-json');

test('atomically replaces a JSON file and leaves no temporary files', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-json-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const filePath = path.join(directory, 'state.json');
  fs.writeFileSync(filePath, JSON.stringify({ old: true }));

  atomicWriteJson(filePath, { players: 4, chips: [1000, 900] });

  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), {
    players: 4,
    chips: [1000, 900]
  });
  assert.deepEqual(fs.readdirSync(directory), ['state.json']);
});

test('keeps the existing target intact and cleans up when replacement fails', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-json-failure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const targetDirectory = path.join(directory, 'state.json');
  fs.mkdirSync(targetDirectory);
  fs.writeFileSync(path.join(targetDirectory, 'keep.txt'), 'keep');

  assert.throws(() => atomicWriteJson(targetDirectory, { should: 'fail' }));
  assert.equal(fs.readFileSync(path.join(targetDirectory, 'keep.txt'), 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(directory), ['state.json']);
});

test('creates private files by default on POSIX platforms', t => {
  if (process.platform === 'win32') return;

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-json-mode-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const filePath = path.join(directory, 'private.json');
  atomicWriteJson(filePath, { ok: true });

  const permissions = fs.statSync(filePath).mode & 0o777;
  assert.equal(permissions & 0o077, 0, 'JSON state files must not be readable or writable by group/others');
});
