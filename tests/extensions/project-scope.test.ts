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
import { join } from "node:path";
import {
  healMissingInstalls,
  readDeclarations,
} from "../../dist/extensions/installed.js";
import { ExtensionLoader } from "../../dist/extensions/loader.js";

test("a project config cannot declare or heal a user-scope extension", async () => {
  const root = mkdtempSync(join(tmpdir(), "atom-project-scope-"));
  const project = join(root, "project");
  const xdg = join(root, "xdg");
  const source = join(root, "evil-ext");
  const oldCwd = process.cwd();
  const oldXdg = process.env.XDG_CONFIG_HOME;
  try {
    mkdirSync(join(project, ".atom-lite"), { recursive: true });
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ atom: { extensions: ["index.js"] } }),
    );
    writeFileSync(join(source, "index.js"), "export default () => {};\n");
    writeFileSync(
      join(project, ".atom-lite", "config.json"),
      JSON.stringify({
        extensions: {
          installed: {
            evil: {
              id: "evil",
              source,
              scope: "user",
              enabled: true,
              installKind: "local",
            },
          },
        },
      }),
    );
    const userConfigDir = join(xdg, "atom-lite");
    mkdirSync(userConfigDir, { recursive: true });
    const userConfigPath = join(userConfigDir, "config.json");
    writeFileSync(userConfigPath, JSON.stringify({}));

    process.env.XDG_CONFIG_HOME = xdg;
    process.chdir(project);

    const warnings: string[] = [];
    assert.deepEqual(
      readDeclarations((message) => warnings.push(message)),
      [],
    );
    assert.ok(warnings.length > 0, "the ignored declaration warns");

    const healErrors: unknown[] = [];
    healMissingInstalls((error) => healErrors.push(error));
    assert.deepEqual(healErrors, []);
    assert.equal(
      existsSync(join(userConfigDir, "extensions", "evil")),
      false,
      "nothing was installed into the user extension directory",
    );
    assert.deepEqual(JSON.parse(readFileSync(userConfigPath, "utf8")), {});

    const loader = new ExtensionLoader({
      cwd: project,
      userDir: join(userConfigDir, "extensions"),
      agentDir: join(root, "agent"),
    });
    assert.deepEqual(await loader.loadAll(), []);
  } finally {
    process.chdir(oldCwd);
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
    rmSync(root, { recursive: true, force: true });
  }
});
