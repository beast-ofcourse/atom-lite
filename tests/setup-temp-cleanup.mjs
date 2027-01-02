// Removes temp directories created by test files under the OS temp dir so
// repeated local suite runs do not fill /tmp. Loaded via `node --import`.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

// Isolate parallel non-daemon test suites onto private `serve --stdio --port 0`
// servers by default so they never collide on port 7317 or leak detached
// daemons. Dedicated managed-daemon E2E suites delete ATOM_LITE_STANDALONE in
// their child env and configure unique ephemeral ports.
if (process.env.ATOM_LITE_STANDALONE === undefined) {
  process.env.ATOM_LITE_STANDALONE = "1";
}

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
