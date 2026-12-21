import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import {
  bashTool,
  editTool,
  globTool,
  grepTool,
  readTool,
  writeTool,
} from "../../dist/tools/index.js";
import {
  extensionToolToAgentTool,
  TOOL_HASH_PARAM,
} from "../../dist/extensions/tool-adapter.js";
import type { ModelRequest } from "../../dist/types.js";

function dirWithFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cm-cat-"));
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content);
  return dir;
}

interface Captured {
  tools: string[];
  system: string;
}

function makeRuntime(opts: {
  mode?: "direct" | "hybrid" | "execute";
  tools?: any[];
  captured: Captured[];
  respond?: (request: ModelRequest) => any;
}) {
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const provider = new FakeProvider([{ text: "done" }], {
    respond: (request) => {
      opts.captured.push({
        tools: (request.tools ?? []).map((t: any) => t.name),
        system: String(request.messages?.[0]?.content ?? ""),
      });
      return opts.respond?.(request) ?? { text: "done" };
    },
  });
  return new AgentRuntime({
    provider,
    workspace: dir,
    tools: opts.tools ?? [readTool],
    codeMode: { mode: opts.mode ?? "direct" },
  });
}

test("direct mode keeps today's tool list plus execute", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({ mode: "direct", captured });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const names = captured[0]!.tools;
  assert.ok(names.includes("read"), names.join(","));
  assert.ok(names.includes("execute"), names.join(","));
});

test("execute mode offers only execute + session tools", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({ mode: "execute", captured });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const names = captured[0]!.tools;
  assert.ok(names.includes("execute"), names.join(","));
  assert.ok(!names.includes("read"), names.join(","));
  assert.ok(
    !names.some(
      (n) =>
        n === "read" ||
        n === "write" ||
        n === "edit" ||
        n === "grep" ||
        n === "bash",
    ),
    names.join(","),
  );
  assert.ok(
    names.every((n) =>
      ["execute", "question", "task", "todo", "goal"].includes(n),
    ),
    names.join(","),
  );
});

test("hybrid mode keeps edit/write/bash direct and hides bulk read tools", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({
    mode: "hybrid",
    tools: [readTool, grepTool, globTool, editTool, writeTool, bashTool],
    captured,
  });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const names = captured[0]!.tools;
  for (const kept of ["execute", "edit", "write", "bash"]) {
    assert.ok(names.includes(kept), names.join(","));
  }
  for (const hidden of ["read", "grep", "glob"]) {
    assert.ok(!names.includes(hidden), names.join(","));
  }
});

test("hybrid mode catalogs hidden read tools but not direct edit", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({
    mode: "hybrid",
    tools: [readTool, editTool],
    captured,
  });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const { system } = captured[0]!;
  assert.ok(
    system.includes("Hybrid Code Mode is active"),
    system.slice(0, 2000),
  );
  assert.ok(system.includes("tools.read"), system.slice(0, 2000));
  assert.ok(!system.includes("tools.edit"), system.slice(0, 2000));
});

test("hybrid mode: a script can call a hidden built-in tool end to end", async () => {
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: {
            code: "const r = await tools.read({ path: 'a.txt' }); return r;",
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const rt = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool, editTool],
    codeMode: { mode: "hybrid" },
  });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult, "no execute result");
  assert.ok(toolResult.content.includes("hello"), toolResult.content);
});

test("unknown mode from a programmatic caller falls back to direct everywhere", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({
    mode: "bogus" as any,
    tools: [readTool, editTool],
    captured,
  });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const { tools, system } = captured[0]!;
  assert.ok(tools.includes("read"), tools.join(","));
  assert.ok(tools.includes("edit"), tools.join(","));
  assert.ok(tools.includes("execute"), tools.join(","));
  assert.ok(!system.includes("Code Mode tools"), system.slice(0, 2000));
  assert.ok(!system.includes("Catalog-first"), system.slice(0, 2000));
});

test("hybrid mode with only direct tools appends no empty catalog", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({ mode: "hybrid", tools: [editTool], captured });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const { tools, system } = captured[0]!;
  assert.ok(tools.includes("edit"), tools.join(","));
  assert.ok(tools.includes("execute"), tools.join(","));
  assert.ok(!system.includes("Code Mode tools"), system.slice(0, 2000));
  assert.ok(
    !system.includes("Hybrid Code Mode is active"),
    system.slice(0, 2000),
  );
});

test("hybrid mode catalogs an explicitly direct-exposure tool for scripts", async () => {
  const directExt = {
    ...readTool,
    definition: { ...readTool.definition, name: "ext_direct" },
    exposure: "direct",
  };
  const captured: Captured[] = [];
  const rt = makeRuntime({ mode: "hybrid", tools: [directExt], captured });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const { tools, system } = captured[0]!;
  assert.ok(!tools.includes("ext_direct"), tools.join(","));
  assert.ok(system.includes("tools.ext_direct"), system.slice(0, 2000));
});

test("execute mode carries a signature for every hidden tool in system text, not full schemas in the tool list", async () => {
  const captured: Captured[] = [];
  const rt = makeRuntime({ mode: "execute", captured });
  await rt.runAgentTurn(
    "hi",
    new InMemorySession("s", "."),
    new AbortController().signal,
  );
  const { tools, system } = captured[0]!;
  assert.ok(system.includes("tools.read"), system.slice(0, 2000));
  assert.ok(system.includes("Code Mode tools"), system.slice(0, 2000));
  assert.ok(!tools.includes("read"));
});

test("system text is identical across turns for unchanged inventory and changes when inventory changes", async () => {
  const captured: Captured[] = [];
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const rt = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }], {
      respond: (request) => {
        captured.push({
          tools: (request.tools ?? []).map((t: any) => t.name),
          system: String(request.messages?.[0]?.content ?? ""),
        });
        return { text: "done" };
      },
    }),
    workspace: dir,
    tools: [readTool],
    codeMode: { mode: "execute" },
  });
  const session = new InMemorySession("s", dir);
  const signal = new AbortController().signal;
  await rt.runAgentTurn("one", session, signal);
  await rt.runAgentTurn("two", session, signal);
  assert.equal(captured[0]!.system, captured[1]!.system);
  const added = {
    ...readTool,
    definition: { ...readTool.definition, name: "read2" },
  };
  rt.setTools([readTool, added]);
  await rt.runAgentTurn("three", session, signal);
  assert.notEqual(captured[2]!.system, captured[1]!.system);
  assert.ok(
    captured[2]!.system.includes("tools.read2"),
    captured[2]!.system.slice(0, 2000),
  );
});

test("catalog clears when inventory empties or Code Mode is disabled", async () => {
  const captured: Captured[] = [];
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const rt = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }], {
      respond: (request) => {
        captured.push({
          tools: (request.tools ?? []).map((t: any) => t.name),
          system: String(request.messages?.[0]?.content ?? ""),
        });
        return { text: "done" };
      },
    }),
    workspace: dir,
    tools: [readTool],
    codeMode: { mode: "execute" },
  });
  const session = new InMemorySession("s", dir);
  const signal = new AbortController().signal;
  await rt.runAgentTurn("one", session, signal);
  assert.ok(captured[0]!.system.includes("tools.read"));
  rt.setTools([]);
  await rt.runAgentTurn("two", session, signal);
  assert.ok(
    !captured[1]!.system.includes("tools.read"),
    captured[1]!.system.slice(0, 2000),
  );
  assert.ok(
    !captured[1]!.system.includes("Code Mode tools"),
    captured[1]!.system.slice(0, 2000),
  );
});

test("a script can call a hidden built-in tool end to end", async () => {
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: {
            code: "const r = await tools.read({ path: 'a.txt' }); return r;",
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const rt = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    codeMode: { mode: "execute" },
  });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult, "no execute result");
  assert.ok(toolResult.content.includes("hello"), toolResult.content);
});

test("hidden extension tool: catalog omits definition hash, script can call it, direct call still enforces hash", async () => {
  const dir = dirWithFiles({});
  const ext = extensionToolToAgentTool(
    {
      name: "ext_echo",
      label: "Echo",
      description: "Echo back",
      parameters: {
        type: "object",
        properties: { msg: { type: "string" } },
        required: ["msg"],
      },
      execute: async (_id: string, args: any) => `echo:${args.msg}`,
    } as any,
    {} as any,
    "myext",
  );

  // direct call keeps enforcing the definition-hash token; wrong token rejected
  assert.ok(
    (ext.definition.parameters.required as string[]).includes(TOOL_HASH_PARAM),
  );
  const direct = await ext.execute(
    {
      id: "d1",
      name: "ext_echo",
      arguments: { msg: "hi", [TOOL_HASH_PARAM]: "wrong" },
    } as any,
    {} as any,
  );
  assert.equal(direct.isError, true, JSON.stringify(direct));

  const captured: Captured[] = [];
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          {
            id: "e1",
            name: "execute",
            arguments: { code: "return await tools.ext_echo({ msg: 'hi' });" },
          },
        ],
      },
      { text: "done" },
    ],
    {
      respond: (request) => {
        captured.push({
          tools: (request.tools ?? []).map((t: any) => t.name),
          system: String(request.messages?.[0]?.content ?? ""),
        });
        return undefined;
      },
    },
  );
  const rt = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [ext],
    codeMode: { mode: "execute" },
  });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);

  const system = captured[0]!.system;
  assert.ok(system.includes("tools.ext_echo"), system.slice(0, 2000));
  assert.ok(!system.includes(TOOL_HASH_PARAM), system.slice(0, 2000));
  // catalog shows only the real parameter
  assert.ok(system.includes("msg"), system.slice(0, 2000));

  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult, "no execute result");
  assert.ok(toolResult.content.includes("echo:hi"), toolResult.content);
});
