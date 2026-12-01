'use strict';

const fs = require('fs');

/**
 * Read a JSON object from UTF-8, UTF-8 BOM, or UTF-16 (with or without BOM).
 * Windows PowerShell 5.1 Set-Content writes UTF-16 LE by default. Node's
 * utf8 JSON.parse rejects that file, which previously looked like missing
 * PostgreSQL credentials.
 *
 * @param {string} filePath
 * @returns {object}
 */
function readJsonObject(filePath) {
  const buf = fs.readFileSync(filePath);
  if (!buf || buf.length === 0) {
    const err = new Error(`JSON file is empty: ${filePath}`);
    err.code = 'QMS_JSON_EMPTY';
    throw err;
  }

  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    text = buf.slice(2).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const sliced = buf.slice(2);
    const le = Buffer.alloc(sliced.length);
    for (let i = 0; i + 1 < sliced.length; i += 2) {
      le[i] = sliced[i + 1];
      le[i + 1] = sliced[i];
    }
    text = le.toString('utf16le');
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    text = buf.slice(3).toString('utf8');
  } else if (buf.includes(0x00)) {
    text = buf.toString('utf16le');
  } else {
    text = buf.toString('utf8');
  }

  text = String(text || '').replace(/^\uFEFF/, '').trim();
  return JSON.parse(text);
}

module.exports = {
  readJsonObject,
};
