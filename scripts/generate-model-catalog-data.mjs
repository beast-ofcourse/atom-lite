import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromRoot = createRequire(join(repoRoot, "package.json"));
const snapshot = requireFromRoot("@opencode-ai/models/snapshot");
const { supportsVisionFromModelEntry } = await import(
  pathToFileURL(join(repoRoot, "dist/providers/context-window.js")).href
);

const options = [];
const optionIndex = new Map();
function optionId(entry) {
  if (entry === undefined) return -1;
  const key = JSON.stringify(entry);
  let index = optionIndex.get(key);
  if (index === undefined) {
    index = options.length;
    optionIndex.set(key, index);
    options.push(entry);
  }
  return index;
}

const canonicalIds = [];
const canonicalIndex = new Map();
function canonicalId(entry) {
  if (typeof entry !== "string" || !entry) return -1;
  let index = canonicalIndex.get(entry);
  if (index === undefined) {
    index = canonicalIds.length;
    canonicalIndex.set(entry, index);
    canonicalIds.push(entry);
  }
  return index;
}

function visionCode(model) {
  const value = supportsVisionFromModelEntry(model);
  return value === true ? 1 : value === false ? 0 : -1;
}

const providers = {};
for (const providerId of Object.keys(snapshot.providers).sort()) {
  const sourceProvider = snapshot.providers[providerId];
  const models = {};
  for (const modelId of Object.keys(sourceProvider.models ?? {}).sort()) {
    const model = sourceProvider.models[modelId];
    if (model.id !== modelId) {
      throw new Error(
        `model id mismatch for ${providerId}/${modelId}: ${model.id}`,
      );
    }
    models[modelId] = [
      model.limit?.context ?? 0,
      model.limit?.output ?? 0,
      model.reasoning === true ? 1 : 0,
      visionCode(model),
      optionId(model.reasoning_options),
      canonicalId(model.canonical_model_id),
    ];
  }
  providers[providerId] = models;
}

const canonical = {};
for (const modelId of Object.keys(snapshot.models ?? {}).sort()) {
  const model = snapshot.models[modelId];
  canonical[modelId] = [
    model.reasoning === true ? 1 : 0,
    model.limit?.context ?? 0,
    model.limit?.output ?? 0,
    visionCode(model),
  ];
}

const dataPath = join(repoRoot, "src", "providers", "model-catalog.data.json");
writeFileSync(
  dataPath,
  JSON.stringify({ options, canonicalIds, providers, canonical }) + "\n",
  "utf8",
);

const modelIds = [
  ...new Set(Object.values(providers).flatMap((models) => Object.keys(models))),
].sort();
const indexPath = join(
  repoRoot,
  "src",
  "providers",
  "model-catalog.index.json",
);
writeFileSync(indexPath, JSON.stringify(modelIds) + "\n", "utf8");

console.log(
  `wrote ${dataPath}: ${Object.keys(providers).length} providers, ${modelIds.length} model ids, ${options.length} option sets, ${canonicalIds.length} canonical ids`,
);
