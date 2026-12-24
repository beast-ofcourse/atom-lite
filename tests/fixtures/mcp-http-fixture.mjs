#!/usr/bin/env node
// In-process Streamable HTTP MCP fixture for parity tests. Also runnable:
// `node mcp-http-fixture.mjs [port]` prints `PORT <n>` on stdout.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const LEGACY = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

export function createMcpHttpFixture(options = {}) {
  const state = {
    requests: [],
    initializeCount: 0,
    sessionCounter: 0,
    sessions: new Set(),
    streamClients: new Set(),
    validTokens: new Set(options.validTokens ?? []),
    oauthCodes: new Set(),
    tokenRequests: [],
    registrationRequests: [],
    expiredSessionsArmed: new Set(options.expireSessionIds ?? []),
    failInitializeRemaining: options.failInitializeTimes ?? 0,
    tools: options.tools ?? [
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
    callResult: options.callResult ?? null,
    instructions:
      options.instructions ??
      "HTTP fixture instructions first line.\nSecond line of HTTP instructions.",
    capabilities: options.capabilities ?? {
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    },
  };

  function sendJson(res, status, body, extraHeaders = {}) {
    if (options.sse && status === 200 && body && typeof body === "object") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        ...extraHeaders,
      });
      res.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      return;
    }
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...extraHeaders,
    });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }

  function sendResult(res, id, result, extraHeaders = {}) {
    sendJson(res, 200, { jsonrpc: "2.0", id, result }, extraHeaders);
  }

  function sendError(res, id, status, code, message) {
    if (id === undefined) {
      res.writeHead(status, { "Content-Type": "text/plain" });
      res.end(message);
      return;
    }
    sendJson(res, status, {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const base = `http://127.0.0.1:${server.address()?.port ?? 0}`;
    const record = {
      method: req.method,
      path: url.pathname,
      url: `${req.method} ${url.pathname}${url.search}`,
      search: url.search,
      headers: { ...req.headers },
      body: "",
    };
    state.requests.push(record);

    if (url.pathname === "/redirect" && req.method === "POST") {
      record.body = await readBody(req);
      res.writeHead(307, {
        Location: options.redirectTarget ?? `${base}/target`,
      });
      res.end();
      return;
    }
    // "/target" falls through to normal MCP handling below.

    // OAuth endpoints.
    if (options.oauth) {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        sendJson(res, 200, { authorization_servers: [base] });
        return;
      }
      if (url.pathname === "/.well-known/openid-configuration") {
        sendJson(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          scopes_supported: ["mcp"],
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
        return;
      }
      if (url.pathname === "/register" && req.method === "POST") {
        record.body = await readBody(req);
        state.registrationRequests.push(record.body);
        sendJson(res, 201, {
          client_id: "dyn-client",
          client_secret: "dyn-secret",
        });
        return;
      }
      if (url.pathname === "/authorize" && req.method === "GET") {
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const authState = url.searchParams.get("state") ?? "";
        state.oauthCodes.add("authcode");
        const target = new URL(redirectUri);
        target.searchParams.set("code", "authcode");
        target.searchParams.set("state", authState);
        res.writeHead(302, { Location: target.href });
        res.end();
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        record.body = await readBody(req);
        const params = new URLSearchParams(record.body);
        state.tokenRequests.push(Object.fromEntries(params));
        const grant = params.get("grant_type");
        if (
          grant === "refresh_token" &&
          params.get("refresh_token") === "refresh-1"
        ) {
          state.validTokens.add("good-token-2");
          sendJson(res, 200, {
            access_token: "good-token-2",
            refresh_token: "refresh-2",
            expires_in: 3600,
            token_type: "Bearer",
          });
          return;
        }
        if (
          grant === "authorization_code" &&
          params.get("code") === "authcode" &&
          params.get("code_verifier")
        ) {
          state.validTokens.add("good-token");
          sendJson(res, 200, {
            access_token: "good-token",
            refresh_token: "refresh-1",
            expires_in: 3600,
            token_type: "Bearer",
          });
          return;
        }
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
    }

    if (req.method === "GET") {
      if (options.sseStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(": connected\n\n");
        state.streamClients.add(res);
        req.on("close", () => state.streamClients.delete(res));
        return;
      }
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    record.body = await readBody(req);
    let msg = {};
    try {
      msg = record.body ? JSON.parse(record.body) : {};
    } catch {}
    record.json = msg;

    if (options.requireToken) {
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!state.validTokens.has(token)) {
        sendError(res, msg?.id, 401, 401, "unauthorized");
        return;
      }
    }
    if (
      options.codemodeReject &&
      new URL(
        record.url.split(" ").slice(1).join(" ") || "/",
        "http://x",
      ).searchParams.get("codemode") === "false" &&
      msg.method === "initialize"
    ) {
      sendError(res, msg.id, 400, 400, "codemode query parameter rejected");
      return;
    }

    const sessionHeader = req.headers["mcp-session-id"];
    if (
      msg.method === "tools/call" &&
      sessionHeader &&
      state.expiredSessionsArmed.has(sessionHeader)
    ) {
      state.expiredSessionsArmed.delete(sessionHeader);
      sendError(res, msg.id, 404, 404, "session expired");
      return;
    }

    switch (msg.method) {
      case "initialize": {
        state.initializeCount++;
        if (state.failInitializeRemaining > 0) {
          state.failInitializeRemaining--;
          sendError(
            res,
            msg.id,
            options.failStatus ?? 503,
            options.failStatus ?? 503,
            "temporarily unavailable",
          );
          return;
        }
        state.sessionCounter++;
        const sessionId = `session-${state.sessionCounter}`;
        state.sessions.add(sessionId);
        const requested = msg.params?.protocolVersion;
        const protocolVersion =
          options.protocolVersion ??
          (LEGACY.includes(requested) || requested === "2026-07-28"
            ? requested
            : "2025-06-18");
        sendResult(
          res,
          msg.id,
          {
            protocolVersion,
            capabilities: state.capabilities,
            serverInfo: { name: "http-fixture" },
            instructions: state.instructions,
          },
          { "Mcp-Session-Id": sessionId },
        );
        return;
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        res.writeHead(202);
        res.end();
        return;
      case "tools/list":
        sendResult(res, msg.id, { tools: state.tools });
        return;
      case "tools/call": {
        if (state.callResult) {
          sendResult(res, msg.id, state.callResult);
          return;
        }
        const text = msg.params?.arguments?.text ?? "";
        sendResult(res, msg.id, {
          content: [{ type: "text", text: `echo:${text}` }],
          isError: false,
        });
        return;
      }
      case "resources/list":
        sendResult(res, msg.id, {
          resources: [
            {
              uri: "fixture://note",
              name: "Note",
              description: "A text note",
              mimeType: "text/plain",
            },
          ],
        });
        return;
      case "resources/templates/list":
        sendResult(res, msg.id, {
          resourceTemplates: [
            {
              uriTemplate: "fixture://item/{id}",
              name: "Item",
              mimeType: "application/octet-stream",
            },
          ],
        });
        return;
      case "resources/read": {
        const uri = msg.params?.uri;
        if (uri === "fixture://note") {
          sendResult(res, msg.id, {
            contents: [{ uri, mimeType: "text/plain", text: "note body" }],
          });
        } else if (uri === "fixture://blob") {
          sendResult(res, msg.id, {
            contents: [
              {
                uri,
                mimeType: "application/octet-stream",
                blob: Buffer.from([0, 1, 2, 255]).toString("base64"),
              },
            ],
          });
        } else {
          sendError(res, msg.id, 200, -32602, "unknown resource");
        }
        return;
      }
      case "prompts/list":
        sendResult(res, msg.id, {
          prompts: [
            {
              name: "greet",
              description: "Greet someone",
              arguments: [{ name: "who", required: true }, { name: "punct" }],
            },
          ],
        });
        return;
      case "prompts/get": {
        const args = msg.params?.arguments ?? {};
        sendResult(res, msg.id, {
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
        return;
      }
      default:
        if (msg.id !== undefined) {
          sendError(res, msg.id, 200, -32601, "method not found");
        } else {
          res.writeHead(202);
          res.end();
        }
    }
  });

  return {
    state,
    server,
    async listen(port = 0) {
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
      const actual = server.address().port;
      return { port: actual, url: `http://127.0.0.1:${actual}/mcp` };
    },
    port() {
      return server.address()?.port;
    },
    url(extraPath = "/mcp") {
      return `http://127.0.0.1:${server.address()?.port}${extraPath}`;
    },
    pushNotification(method, params = {}) {
      const data = `data: ${JSON.stringify({ jsonrpc: "2.0", method, params })}\n\n`;
      for (const res of state.streamClients) res.write(data);
    },
    async close() {
      for (const res of state.streamClients) res.end();
      state.streamClients.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const fixture = createMcpHttpFixture({
    oauth: process.env.ATOM_MCP_FIXTURE_OAUTH === "1",
    sseStream: true,
  });
  const { port } = await fixture.listen(Number(process.argv[2] ?? 0));
  process.stdout.write(`PORT ${port}\n`);
}
