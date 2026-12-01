'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Persist JSON by writing a private temporary file and atomically renaming it.
 * The target file is left untouched if serialization or writing fails.
 */
function atomicWriteJson(filePath, value, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('A non-empty file path is required.');
  }

  const directory = path.dirname(filePath);
  const fileName = path.basename(filePath);
  if (!fileName) throw new TypeError('A file name is required.');

  const mode = options.mode === undefined ? 0o600 : options.mode;
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    throw new TypeError('File mode must be an integer between 0 and 0o777.');
  }

  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== 'string') {
    throw new TypeError('Value cannot be represented as JSON.');
  }

  const temporaryPath = path.join(
    directory,
    `.${fileName}.${process.pid}.${crypto.randomUUID()}.tmp`
  );

  let descriptor = null;
  let temporaryFileExists = false;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', mode);
    temporaryFileExists = true;
    fs.writeFileSync(descriptor, serialized + '\n', 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;

    fs.renameSync(temporaryPath, filePath);
    temporaryFileExists = false;
  } catch (error) {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch (_closeError) { /* Preserve original error. */ }
    }
    if (temporaryFileExists) {
      try { fs.unlinkSync(temporaryPath); } catch (_cleanupError) { /* Preserve original error. */ }
    }
    throw error;
  }
}

module.exports = atomicWriteJson;
