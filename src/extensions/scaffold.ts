import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type ScaffoldLanguage = "ts" | "lua";

export interface ScaffoldResult {
  dir: string;
  fixture: string;
}

const TEMPLATES = {
  ts: {
    entry: "index.ts",
    fixture: "test.ts",
    entrySource: "export default () => {};\n",
    fixtureSource: [
      "export default () => {};",
      "",
      "export function test(ctx) {",
      "  ctx.assert.equal(1, 1);",
      "}",
      "",
    ].join("\n"),
  },
  lua: {
    entry: "index.lua",
    fixture: "test.lua",
    entrySource: ["activate = function(pi)", "end", ""].join("\n"),
    fixtureSource: [
      "activate = function(pi)",
      "end",
      "",
      "test = function(ctx)",
      "  ctx.assert.equal(1, 1)",
      "end",
      "",
    ].join("\n"),
  },
} as const;

export function scaffoldExtension(
  name: string,
  language: ScaffoldLanguage,
  cwd: string,
): ScaffoldResult {
  const root = resolve(cwd);
  const dir = resolve(root, name);
  if (
    !name ||
    name === "." ||
    name === ".." ||
    basename(dir) !== name ||
    dirname(dir) !== root
  ) {
    throw new Error(`invalid extension name: ${name}`);
  }
  if (existsSync(dir)) throw new Error(`directory already exists: ${name}`);

  const template = TEMPLATES[language];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, template.entry), template.entrySource);
  writeFileSync(join(dir, template.fixture), template.fixtureSource);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name,
        version: "0.1.0",
        atom: { extensions: [template.entry] },
      },
      null,
      2,
    ) + "\n",
  );
  return { dir, fixture: join(dir, template.fixture) };
}
