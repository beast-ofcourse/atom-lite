// E2E: share mode binds the web UI to the LAN and prints a QR-ready URL.
// No tunnel process or third-party service is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

interface Fixture {
  root: string;
  project: string;
  home: string;
  configHome: string;
  stateHome: string;
  agentDir: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-share-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  const configDir = join(configHome, "atom-lite");
  const agentDir = join(root, "agent");
  for (const dir of [project, home, configDir, stateHome, agentDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(configDir, "config.json"), "{}");
  return { root, project, home, configHome, stateHome, agentDir };
}

function launch(env: Fixture): ChildProcess {
  return spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "serve",
      "0",
      "--share",
      "--no-qr",
    ],
    {
      cwd: env.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: env.home,
        XDG_CONFIG_HOME: env.configHome,
        XDG_STATE_HOME: env.stateHome,
        PI_CODING_AGENT_DIR: env.agentDir,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function waitForOutput(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs = 20_000,
): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${pattern}:\n${output}`)),
      timeoutMs,
    );
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = output.match(pattern);
      if (match) {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.stderr?.off("data", onData);
        resolve(match);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`share command exited (${code}):\n${output}`));
    });
  });
}

function rawRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function readFirstSseEvent(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; event: DaemonEvent }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { accept: "text/event-stream", ...headers },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.resume();
          res.on("end", () =>
            reject(new Error(`SSE failed with HTTP ${status}`)),
          );
          return;
        }
        const controller = new AbortController();
        const webStream = Readable.toWeb(
          res,
        ) as unknown as ReadableStream<Uint8Array>;
        void (async () => {
          try {
            for await (const frame of parseSseStream(
              webStream,
              controller.signal,
            )) {
              if (!frame.data) continue;
              const event = JSON.parse(frame.data) as DaemonEvent;
              controller.abort();
              req.destroy();
              res.destroy();
              resolve({ status, event });
              return;
            }
            reject(new Error("SSE stream ended before first event"));
          } catch (err) {
            if (!controller.signal.aborted) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        })();
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("share mode binds the LAN and accepts the printed host", async () => {
  const env = fixture();
  const child = launch(env);
  try {
    const ready = await waitForOutput(
      child,
      /local web UI at (http:\/\/\S+)[\s\S]*?shared UI at (http:\/\/\S+)/,
    );
    const localPort = Number(new URL(ready[1]).port);
    const shareUrl = new URL(ready[2]);
    const token = shareUrl.searchParams.get("token");
    assert.ok(token, "shared URL includes the run token");
    const allowedHost = shareUrl.hostname;
    assert.match(
      allowedHost,
      /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/,
      "shared URL uses a private LAN address",
    );

    const encodedToken = encodeURIComponent(token);
    const path = `/?token=${encodedToken}`;
    assert.equal(
      (await rawRequest(localPort, path, { host: allowedHost })).status,
      200,
      "the LAN host is accepted",
    );
    assert.equal(
      (await rawRequest(localPort, path, { host: "evil.example.test" })).status,
      403,
      "a foreign host is forbidden",
    );
    assert.equal(
      (await rawRequest(localPort, "/", { host: allowedHost })).status,
      401,
      "the token is still required",
    );
    assert.equal(
      (await rawRequest(localPort, "/api/info", { host: allowedHost })).status,
      401,
      "API also requires the token",
    );
    assert.equal(
      (
        await rawRequest(localPort, `/api/info?token=${encodedToken}`, {
          host: "evil.example.test",
        })
      ).status,
      403,
      "a foreign host is forbidden on API routes",
    );

    const infoRes = await rawRequest(
      localPort,
      `/api/info?token=${encodedToken}`,
      { host: allowedHost },
    );
    assert.equal(
      infoRes.status,
      200,
      "authenticated HTTP API accepts LAN host",
    );
    const info = JSON.parse(infoRes.body) as { status: string; urls: string[] };
    assert.equal(info.status, "ready");
    assert.ok(
      info.urls.includes(`http://${allowedHost}:${localPort}`),
      "daemon info advertises the shared LAN URL",
    );

    const sse = await readFirstSseEvent(
      localPort,
      `/api/event?token=${encodedToken}`,
      { host: allowedHost },
    );
    assert.equal(sse.status, 200);
    assert.equal(sse.event.type, "server.connected");
    assert.ok(
      typeof (sse.event.data as { subscriberId?: unknown })?.subscriberId ===
        "string" &&
        (sse.event.data as { subscriberId: string }).subscriberId.length > 0,
      "SSE stream authenticates over the shared LAN host",
    );
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  }
});
