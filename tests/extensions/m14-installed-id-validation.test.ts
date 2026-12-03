// Regression for M14: extension ids are path segments. An unvalidated id let
// `extension remove` rename or unlink arbitrary JSON outside
// <agentDir>/extension-state through ExtensionStore.archive().
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultAgentDir,
  defaultUserConfigPath,
} from "../../dist/config/paths.js";
import { InstalledExtensionSchema } from "../../dist/config/schema.js";
import {
  installedDir,
  removeInstalled,
} from "../../dist/extensions/installed.js";
import { ExtensionStore } from "../../dist/extensions/store.js";

const INVALID_IDS = [
  "",
  ".",
  "..",
  "../victim",
  "../../outside",
  "..\\victim",
  "a/b",
  "a\\b",
  "nul\0id",
];

const SAFE_IDS = ["alpha", "alpha.beta", "alpha-beta", "alpha_beta", "ext:sub"];

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function withConfigEnv(run: () => void): void {
  const root = mkdtempSync(join(tmpdir(), "atom-lite-m14-"));
  const keys = [
    "HOME",
    "XDG_CONFIG_HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "PI_CODING_AGENT_DIR",
  ] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.APPDATA = join(root, "appdata");
  process.env.LOCALAPPDATA = join(root, "localappdata");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    run();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function writeInstalled(configPath: string, ids: string[]): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const installed: Record<string, unknown> = {};
  for (const id of ids) {
    installed[id] = {
      id,
      source: `local:${id}`,
      scope: "user",
      enabled: true,
      installKind: "local",
    };
  }
  writeFileSync(configPath, JSON.stringify({ extensions: { installed } }));
}

test("InstalledExtensionSchema rejects ids that are not one path segment", () => {
  const base = { source: "local:ext", scope: "user", installKind: "local" };
  for (const id of INVALID_IDS) {
    assert.equal(
      InstalledExtensionSchema.safeParse({ ...base, id }).success,
      false,
      `accepted ${JSON.stringify(id)}`,
    );
  }
  for (const id of SAFE_IDS) {
    assert.equal(
      InstalledExtensionSchema.safeParse({ ...base, id }).success,
      true,
      `rejected ${JSON.stringify(id)}`,
    );
  }
});

test("ExtensionStore rejects unsafe ids and keeps safe ids in the state dir", () => {
  const root = mkdtempSync(join(tmpdir(), "atom-lite-m14-store-"));
  try {
    const agentDir = join(root, "agent");
    for (const id of INVALID_IDS) {
      assert.throws(
        () => new ExtensionStore({ id, agentDir }),
        /invalid extension id/,
        JSON.stringify(id),
      );
    }
    const store = new ExtensionStore({ id: "acme-tools", agentDir });
    assert.equal(
      store.filePath,
      join(agentDir, "extension-state", "acme-tools.json"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive renames a safe id and replaces an existing .bak", () => {
  const root = mkdtempSync(join(tmpdir(), "atom-lite-m14-archive-"));
  try {
    const file = join(root, "agent", "extension-state", "app.json");
    const store = new ExtensionStore({
      id: "app",
      agentDir: join(root, "agent"),
    });
    store.set("a", 1);
    writeFileSync(`${file}.bak`, JSON.stringify({ stale: true }));

    store.archive();

    assert.equal(existsSync(file), false);
    assert.deepEqual(readJson(`${file}.bak`), { version: 1, value: { a: 1 } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archive refuses to unlink or rename outside extension-state", () => {
  const root = mkdtempSync(join(tmpdir(), "atom-lite-m14-containment-"));
  try {
    const outside = join(root, "victim.json");
    writeFileSync(outside, JSON.stringify({ keep: true }));
    writeFileSync(`${outside}.bak`, JSON.stringify({ keep: "bak" }));
    const store = new ExtensionStore({
      id: "safe",
      agentDir: join(root, "agent"),
    });
    Object.defineProperty(store, "filePath", { value: outside });

    assert.throws(() => store.archive(), /escapes the state directory/);
    assert.deepEqual(readJson(outside), { keep: true });
    assert.deepEqual(readJson(`${outside}.bak`), { keep: "bak" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeInstalled touches nothing for traversal ids from config", () => {
  withConfigEnv(() => {
    const agentDir = defaultAgentDir();
    const configPath = defaultUserConfigPath();
    const ids = ["../victim", "../../outside", "..\\victim", "a/b"];
    writeInstalled(configPath, ids);

    const victims = new Map<string, string>();
    const plant = (file: string, marker: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ marker }));
      writeFileSync(`${file}.bak`, JSON.stringify({ marker: `${marker}-bak` }));
      victims.set(file, marker);
    };
    plant(join(agentDir, "victim.json"), "agent-victim");
    plant(join(dirname(agentDir), "outside.json"), "outside-victim");
    plant(join(agentDir, "extension-state", "a", "b.json"), "nested-victim");
    plant(join(agentDir, "extension-state", "..\\victim.json"), "backslash");

    for (const id of ids) {
      assert.equal(removeInstalled(id), undefined, id);
    }

    for (const [file, marker] of victims) {
      assert.deepEqual(readJson(file), { marker }, file);
      assert.deepEqual(
        readJson(`${file}.bak`),
        { marker: `${marker}-bak` },
        file,
      );
    }
    const config = readJson(configPath) as {
      extensions?: { installed?: Record<string, unknown> };
    };
    assert.deepEqual(
      Object.keys(config.extensions?.installed ?? {}).sort(),
      [...ids].sort(),
    );
  });
});

test("removeInstalled still removes and archives a safe id", () => {
  withConfigEnv(() => {
    const agentDir = defaultAgentDir();
    const configPath = defaultUserConfigPath();
    writeInstalled(configPath, ["safe-ext"]);

    const storeFile = join(agentDir, "extension-state", "safe-ext.json");
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, JSON.stringify({ version: 1, value: { k: "v" } }));
    const installDir = join(installedDir("user"), "safe-ext");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "index.js"), "export default () => {};\n");

    const removed = removeInstalled("safe-ext");

    assert.equal(removed?.id, "safe-ext");
    assert.equal(existsSync(installDir), false);
    assert.equal(existsSync(storeFile), false);
    assert.deepEqual(readJson(`${storeFile}.bak`), {
      version: 1,
      value: { k: "v" },
    });
    const config = readJson(configPath) as {
      extensions?: { installed?: Record<string, unknown> };
    };
    assert.equal(config.extensions?.installed?.["safe-ext"], undefined);
  });
});
