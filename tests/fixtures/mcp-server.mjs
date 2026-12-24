#!/usr/bin/env node
// Minimal MCP stdio server used by the opt-in smoke test. Set
// ATOM_MCP_FIXTURE_MODE=full for the conformance fixture surface.
const FULL = process.env.ATOM_MCP_FIXTURE_MODE === "full";
let buffer = "";
const pendingServerRequests = new Map();
let nextServerRequestId = 900;

const LEGACY_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
];

function serverRequest(method, params) {
  const id = nextServerRequestId++;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    write({ jsonrpc: "2.0", id, method, params });
  });
}

const FULL_TOOLS = [
  {
    name: "echo",
    description: "Echo",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "structured",
    description: "Structured result",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "picture",
    description: "Image result",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ask_me",
    description: "Elicits form input then roots",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "whereami",
    description: "Asks for roots",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(msg) {
  const name = msg.params?.name;
  const args = msg.params?.arguments ?? {};
  if (name === "echo") {
    respond(msg.id, {
      content: [{ type: "text", text: `echo:${args.text}` }],
      isError: false,
    });
    return;
  }
  if (name === "structured") {
    respond(msg.id, {
      content: [{ type: "text", text: JSON.stringify({ answer: 42 }) }],
      structuredContent: { answer: 42, nested: { ok: true } },
    });
    return;
  }
  if (name === "picture") {
    respond(msg.id, {
      content: [
        {
          type: "image",
          mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
        },
      ],
    });
    return;
  }
  if (name === "ask_me") {
    const elicitation = await serverRequest("elicitation/create", {
      mode: "form",
      message: "Fixture needs input",
      requestedSchema: {
        type: "object",
        properties: {
          name: { type: "string", title: "Name" },
          color: { title: "Color", enum: ["red", "blue"] },
          tags: { type: "array", title: "Tags", items: { enum: ["a", "b"] } },
        },
        required: ["name"],
      },
    });
    respond(msg.id, {
      content: [{ type: "text", text: JSON.stringify(elicitation) }],
    });
    return;
  }
  if (name === "whereami") {
    const roots = await serverRequest("roots/list", {});
    const uris =
      roots && typeof roots === "object" && Array.isArray(roots.roots)
        ? roots.roots.map((root) => root.uri).join(",")
        : JSON.stringify(roots);
    respond(msg.id, { content: [{ type: "text", text: uris }] });
    return;
  }
  respond(msg.id, {}, true);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    // Response to a fixture-initiated request.
    if (msg.id !== undefined && pendingServerRequests.has(msg.id)) {
      const resolve = pendingServerRequests.get(msg.id);
      pendingServerRequests.delete(msg.id);
      resolve("result" in msg ? msg.result : { error: msg.error });
      continue;
    }
    if (msg.method === "initialize") {
      const requested = msg.params?.protocolVersion;
      respond(msg.id, {
        protocolVersion: LEGACY_VERSIONS.includes(requested)
          ? requested
          : "2025-06-18",
        capabilities: FULL
          ? {
              tools: { listChanged: true },
              resources: { listChanged: true },
              prompts: { listChanged: true },
            }
          : {},
        serverInfo: { name: "smoke" },
        ...(FULL
          ? {
              instructions:
                "Full fixture instructions first line.\nSecond line of instructions.",
            }
          : {}),
      });
    } else if (msg.method === "notifications/initialized") {
      // no response
    } else if (msg.method === "tools/list") {
      respond(msg.id, {
        tools: FULL
          ? FULL_TOOLS
          : [
              {
                name: "echo",
                description: "Echo",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            ],
      });
    } else if (msg.method === "tools/call") {
      void callTool(msg);
    } else if (FULL && msg.method === "resources/list") {
      respond(msg.id, {
        resources: [
          {
            uri: "fixture://note",
            name: "Note",
            description: "A text note",
            mimeType: "text/plain",
          },
        ],
      });
    } else if (FULL && msg.method === "resources/templates/list") {
      respond(msg.id, {
        resourceTemplates: [
          {
            uriTemplate: "fixture://item/{id}",
            name: "Item",
            mimeType: "application/octet-stream",
          },
        ],
      });
    } else if (FULL && msg.method === "resources/read") {
      const uri = msg.params?.uri;
      if (uri === "fixture://note") {
        respond(msg.id, {
          contents: [{ uri, mimeType: "text/plain", text: "note body" }],
        });
      } else if (uri === "fixture://blob") {
        respond(msg.id, {
          contents: [
            {
              uri,
              mimeType: "application/octet-stream",
              blob: Buffer.from([0, 1, 2, 255]).toString("base64"),
            },
          ],
        });
      } else {
        respond(msg.id, { code: -32602, message: "unknown resource" }, true);
      }
    } else if (FULL && msg.method === "prompts/list") {
      respond(msg.id, {
        prompts: [
          {
            name: "greet",
            description: "Greet someone",
            arguments: [{ name: "who", required: true }, { name: "punct" }],
          },
        ],
      });
    } else if (FULL && msg.method === "prompts/get") {
      const args = msg.params?.arguments ?? {};
      respond(msg.id, {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Hello ${args.who ?? ""}${args.punct ?? ""}`,
            },
          },
        ],
      });
    } else if (msg.id !== undefined) {
      respond(msg.id, {}, true);
    }
  }
});

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function respond(id, result, isError = false) {
  const msg = isError
    ? { jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } }
    : { jsonrpc: "2.0", id, result };
  write(msg);
}

process.stdin.resume();
