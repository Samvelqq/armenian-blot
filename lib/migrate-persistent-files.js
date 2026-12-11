'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Copy legacy JSON state and music into an explicitly configured persistent
 * mount. Never overwrite files already present on the destination volume.
 */
function migratePersistentFiles({ legacyDataDir, dataDir, legacyMusicDir, musicDir }) {
  const result = { copied: [], skipped: [] };
  const same = (a, b) => path.resolve(a) === path.resolve(b);

  if (!same(legacyDataDir, dataDir)) {
    for (const name of ['users.json', 'admin-config.json']) {
      const source = path.join(legacyDataDir, name);
      const target = path.join(dataDir, name);
      if (!fs.existsSync(target) && fs.existsSync(source) && fs.statSync(source).isFile()) {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        try { fs.chmodSync(target, 0o600); } catch (_error) { /* Platform may not support chmod. */ }
        result.copied.push(name);
      } else if (fs.existsSync(target)) {
        result.skipped.push(name);
      }
    }
  }

  if (!same(legacyMusicDir, musicDir) && fs.existsSync(legacyMusicDir)) {
    for (const entry of fs.readdirSync(legacyMusicDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = path.join(legacyMusicDir, entry.name);
      const target = path.join(musicDir, entry.name);
      if (!fs.existsSync(target)) {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        result.copied.push('music/' + entry.name);
      } else {
        result.skipped.push('music/' + entry.name);
      }
    }
  }
  return result;
}

module.exports = migratePersistentFiles;
