'use strict';
// Checks that an uploaded file is a Notes update zip. Throws with a plain message if not.
function readUpdateZip(buf) {
  const AdmZip = require('adm-zip');
  let zip;
  try { zip = new AdmZip(buf); } catch { throw new Error("That file isn't a zip."); }
  const names = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  for (const n of names) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error('That zip has unsafe file paths.');
  }
  if (!names.includes('src/server.js') || !names.includes('src/start.js')) {
    throw new Error("That zip isn't a Notes update. Download notes-server.zip from the latest release.");
  }
  return zip;
}
module.exports = { readUpdateZip };
