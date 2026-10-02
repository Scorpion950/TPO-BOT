const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT_DIR, 'data', 'snapshots');
const STORAGE_DIR = path.join(ROOT_DIR, 'storage');

function dataPath(fileName) {
  return path.join(DATA_DIR, fileName);
}

function storagePath(fileName) {
  return path.join(STORAGE_DIR, fileName);
}

module.exports = {
  dataPath,
  storagePath
};
