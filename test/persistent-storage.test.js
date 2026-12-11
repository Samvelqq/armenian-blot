'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const migratePersistentFiles = require('../lib/migrate-persistent-files');

test('copies existing accounts, admin config and music to a new persistent mount without overwriting', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-persist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacyDataDir = path.join(root, 'legacy-data');
  const dataDir = path.join(root, 'persistent-data');
  const legacyMusicDir = path.join(root, 'legacy-music');
  const musicDir = path.join(root, 'persistent-music');
  fs.mkdirSync(legacyDataDir);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(legacyMusicDir);
  fs.mkdirSync(musicDir);
  fs.writeFileSync(path.join(legacyDataDir, 'users.json'), '{"player":{"chips":850}}');
  fs.writeFileSync(path.join(legacyDataDir, 'admin-config.json'), '{"targetScore":151}');
  fs.writeFileSync(path.join(legacyMusicDir, 'song.mp3'), 'audio bytes');
  fs.writeFileSync(path.join(dataDir, 'admin-config.json'), '{"targetScore":201}');

  const result = migratePersistentFiles({ legacyDataDir, dataDir, legacyMusicDir, musicDir });
  assert.deepEqual(result.copied.sort(), ['music/song.mp3', 'users.json']);
  assert.deepEqual(result.skipped, ['admin-config.json']);
  assert.equal(fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8'), '{"player":{"chips":850}}');
  assert.equal(fs.readFileSync(path.join(dataDir, 'admin-config.json'), 'utf8'), '{"targetScore":201}');
  assert.equal(fs.readFileSync(path.join(musicDir, 'song.mp3'), 'utf8'), 'audio bytes');
});

test('does nothing when configured storage is the existing storage location', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-same-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = migratePersistentFiles({ legacyDataDir: root, dataDir: root, legacyMusicDir: root, musicDir: root });
  assert.deepEqual(result, { copied: [], skipped: [] });
});
