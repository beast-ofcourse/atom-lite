// Removes temp directories created by test files under the OS temp dir so
// repeated local suite runs do not fill /tmp. Loaded via `node --import`.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const tempRoot = path.resolve(tmpdir());
const created = new Set();

const tracked = (dir) => {
  if (typeof dir !== "string" || !dir) return dir;
  const resolved = path.resolve(dir);
  if (resolved === tempRoot || !resolved.startsWith(tempRoot + path.sep)) {
    return dir;
  }
  created.add(resolved);
  return dir;
};

const realMkdtempSync = fs.mkdtempSync;
fs.mkdtempSync = function (prefix, options) {
  return tracked(realMkdtempSync(prefix, options));
};

const realMkdtemp = fs.mkdtemp;
fs.mkdtemp = function (prefix, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = undefined;
  }
  return realMkdtemp(prefix, options, (err, dir) => {
    if (!err) tracked(dir);
    callback(err, dir);
  });
};

syncBuiltinESMExports();

process.on("exit", () => {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: another process may already have removed it.
    }
  }
});
