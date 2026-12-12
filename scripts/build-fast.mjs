import { availableParallelism } from "node:os";
import { stripTypeScriptTypes } from "node:module";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

if (typeof stripTypeScriptTypes !== "function") {
  throw new Error(
    "build:fast requires node:module stripTypeScriptTypes (Node >= 22.13); run npm run build instead",
  );
}

const root = fileURLToPath(new URL("../", import.meta.url));
const srcDir = join(root, "src");
const distDir = join(root, "dist");

const sources = [];
const assets = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path);
    } else if (entry.name.endsWith(".d.ts")) {
      continue;
    } else if (entry.name.endsWith(".ts")) {
      sources.push({
        src: path,
        dest: join(distDir, relative(srcDir, path).slice(0, -3) + ".js"),
      });
    } else if (entry.name.endsWith(".json")) {
      assets.push({ src: path, dest: join(distDir, relative(srcDir, path)) });
    }
  }
};
walk(srcDir);

rmSync(distDir, { recursive: true, force: true });

const workerCode = `
const { parentPort, workerData } = require("node:worker_threads");
const { stripTypeScriptTypes } = require("node:module");
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
for (const job of workerData.jobs) {
  const output = stripTypeScriptTypes(readFileSync(job.src, "utf8"), { mode: "transform" });
  mkdirSync(dirname(job.dest), { recursive: true });
  writeFileSync(job.dest, output);
}
parentPort.postMessage("done");
`;

const workers = [];
try {
  const workerCount = Math.min(availableParallelism(), sources.length);
  const chunks = Array.from({ length: workerCount }, () => []);
  sources.forEach((job, index) => chunks[index % workerCount].push(job));
  await Promise.all(
    chunks.map(
      (jobs) =>
        new Promise((resolve, reject) => {
          if (jobs.length === 0) {
            resolve();
            return;
          }
          const worker = new Worker(workerCode, {
            eval: true,
            workerData: { jobs },
          });
          workers.push(worker);
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
    ),
  );
} finally {
  await Promise.all(workers.map((worker) => worker.terminate()));
}

for (const asset of assets) {
  mkdirSync(dirname(asset.dest), { recursive: true });
  copyFileSync(asset.src, asset.dest);
}
