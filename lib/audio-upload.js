'use strict';

const path = require('node:path');

const MIME_TYPES_BY_EXTENSION = Object.freeze({
  '.mp3': new Set(['audio/mpeg', 'audio/mp3']),
  '.wav': new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave']),
  '.ogg': new Set(['audio/ogg']),
  '.webm': new Set(['audio/webm']),
  '.m4a': new Set(['audio/mp4', 'audio/x-m4a']),
  '.aac': new Set(['audio/aac', 'audio/x-aac']),
  '.flac': new Set(['audio/flac', 'audio/x-flac'])
});

/**
 * Multer's MIME type and original filename both come from the client.
 * Requiring a supported extension and a matching audio MIME type prevents
 * arbitrary HTML/SVG or executable files from being stored in the public
 * music directory under a misleading audio MIME type.
 */
function isAllowedAudioFile(file) {
  if (!file || typeof file !== 'object') return false;
  if (typeof file.originalname !== 'string' || typeof file.mimetype !== 'string') return false;

  const extension = path.extname(file.originalname).toLowerCase();
  const allowedMimeTypes = MIME_TYPES_BY_EXTENSION[extension];
  if (!allowedMimeTypes) return false;

  const mimeType = file.mimetype.split(';', 1)[0].trim().toLowerCase();
  return allowedMimeTypes.has(mimeType);
}

module.exports = isAllowedAudioFile;
