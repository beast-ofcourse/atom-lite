import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type ScaffoldLanguage = "ts" | "lua";

export interface ScaffoldResult {
  dir: string;
  fixture: string;
}

const TS_HELLO = [
  "export default (pi) => {",
  "  pi.registerTool({",
  '    name: "hello",',
  '    label: "Hello",',
  '    description: "Return a greeting for a name.",',
  "    parameters: {",
  '      type: "object",',
  '      properties: { name: { type: "string" } },',
  '      required: ["name"],',
  "    },",
  "    async execute(_toolCallId, params) {",
  '      return { content: [{ type: "text", text: `Hello, ${params.name}!` }] };',
  "    },",
  "  });",
  "};",
  "",
].join("\n");

const LUA_HELLO = [
  "activate = function(pi)",
  "  pi.registerTool({",
  '    name = "hello",',
  '    label = "Hello",',
  '    description = "Return a greeting for a name.",',
  "    parameters = {",
  '      type = "object",',
  '      properties = { name = { type = "string" } },',
  '      required = { "name" },',
  "    },",
  "    execute = function(_id, params)",
  '      return { content = { { type = "text", text = "Hello, " .. params.name .. "!" } } }',
  "    end,",
  "  })",
  "end",
  "",
].join("\n");

const TEMPLATES = {
  ts: {
    entry: "index.ts",
    fixture: "test.ts",
    entrySource: TS_HELLO,
    fixtureSource: [
      TS_HELLO.trimEnd(),
      "",
      "export function test(ctx) {",
      "  ctx.assert.equal(ctx.tools.length, 1);",
      "}",
      "",
    ].join("\n"),
  },
  lua: {
    entry: "index.lua",
    fixture: "test.lua",
    entrySource: LUA_HELLO,
    fixtureSource: [
      LUA_HELLO.trimEnd(),
      "",
      "test = function(ctx)",
      "  ctx.assert.equal(ctx.tools.length, 1)",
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
