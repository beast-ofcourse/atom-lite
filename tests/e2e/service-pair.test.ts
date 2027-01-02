// E2E: real multi-process pairing flow via `atom-lite service pair`:
// browser redirect + HttpOnly SameSite=Lax port-scoped cookie, authenticated API
// & HTML page token embedding (never the daemon password), single-use code expiry,
// JSON token exchange, password rotation invalidation, loopback SSH hint, and QR output.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../../dist/version.js";

const CLI_MAIN = resolve("dist/cli/main.js");
const PAIRING_EXPIRED_MESSAGE =
  "This pairing link expired or was already used. Run `atom-lite service pair` to get a new one.";

interface IsolatedEnv {
  root: string;
  home: string;
  configHome: string;
  stateHome: string;
  cacheHome: string;
  agentDir: string;
  project: string;
  configDir: string;
  stateDir: string;
  serviceRegPath: string;
  ptyRegPath: string;
  env: NodeJS.ProcessEnv;
}

const activeEnvs = new Set<IsolatedEnv>();
const allocatedPorts = new Set<number>();

function createIsolatedEnv(prefix = "atom-e2e-svc-pair-"): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  const cacheHome = join(root, "cache");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [
    home,
    configHome,
    stateHome,
    cacheHome,
    agentDir,
    project,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const configDir =
    platform() === "win32"
      ? join(configHome, "atom-lite")
      : platform() === "darwin"
        ? join(home, "Library", "Application Support", "atom-lite")
        : join(configHome, "atom-lite");

  const stateDir =
    platform() === "win32"
      ? join(stateHome, "atom-lite", "state")
      : platform() === "darwin"
        ? join(home, "Library", "Application Support", "atom-lite", "state")
        : join(stateHome, "atom-lite");

  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ defaultProvider: "none", providers: {} }),
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_CACHE_HOME: cacheHome,
    PI_CODING_AGENT_DIR: agentDir,
    ATOM_LITE_TELEMETRY: "0",
    NO_COLOR: "1",
    ...(platform() === "win32"
      ? { APPDATA: configHome, LOCALAPPDATA: stateHome }
      : {}),
  };
  delete env.ATOM_LITE_STANDALONE;
  delete env.ATOM_LITE_PASSWORD;
  delete env.ATOM_LITE_PTY_HANDOFF;
  delete env.ATOM_LITE_SURFACE;

  const iso: IsolatedEnv = {
    root,
    home,
    configHome,
    stateHome,
    cacheHome,
    agentDir,
    project,
    configDir,
    stateDir,
    serviceRegPath: join(stateDir, "service.json"),
    ptyRegPath: join(stateDir, "pty", "service.json"),
    env,
  };
  activeEnvs.add(iso);
  return iso;
}

async function allocateFreePort(): Promise<number> {
  const held: Array<ReturnType<typeof createServer>> = [];
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const server = createServer();
      await new Promise<void>((res, rej) => {
        server.once("error", rej);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", rej);
          res();
        });
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      held.push(server);
      if (!allocatedPorts.has(address.port)) {
        allocatedPorts.add(address.port);
        return address.port;
      }
    }
    throw new Error("Could not allocate a unique free ephemeral port");
  } finally {
    await Promise.all(
      held.map(
        (srv) =>
          new Promise<void>((res) => {
            srv.close(() => res());
          }),
      ),
    );
  }
}

function runCliAsync(
  iso: IsolatedEnv,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd: iso.project,
      env: iso.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(
        new Error(
          `CLI timed out (${timeoutMs}ms): atom-lite ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function killPidBestEffort(pid: unknown): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
  if (pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function cleanupIsolatedEnv(iso: IsolatedEnv): void {
  activeEnvs.delete(iso);
  const serviceReg = readJsonIfExists<{ pid?: number }>(iso.serviceRegPath);
  const ptyReg = readJsonIfExists<{ pid?: number; socket?: string }>(
    iso.ptyRegPath,
  );

  try {
    spawnSync(process.execPath, [CLI_MAIN, "service", "stop"], {
      cwd: iso.project,
      env: iso.env,
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch {
    // Fallback to SIGKILL below.
  }

  const remainingServiceReg = readJsonIfExists<{ pid?: number }>(
    iso.serviceRegPath,
  );
  const remainingPtyReg = readJsonIfExists<{ pid?: number; socket?: string }>(
    iso.ptyRegPath,
  );
  killPidBestEffort(serviceReg?.pid);
  killPidBestEffort(remainingServiceReg?.pid);
  killPidBestEffort(ptyReg?.pid);
  killPidBestEffort(remainingPtyReg?.pid);

  const socketPath = remainingPtyReg?.socket ?? ptyReg?.socket;
  if (platform() !== "win32" && typeof socketPath === "string" && socketPath) {
    try {
      unlinkSync(socketPath);
    } catch {
      // Already removed.
    }
  }

  try {
    rmSync(iso.root, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`atom-lite:${password}`, "utf8").toString("base64")}`;
}

after(() => {
  for (const iso of [...activeEnvs]) {
    cleanupIsolatedEnv(iso);
  }
});

describe("service pair e2e", () => {
  test("pairing links issue HttpOnly session cookies, embed session token only, enforce single-use, support JSON/QR/SSH hint, and invalidate on password change", async () => {
    const iso = createIsolatedEnv();
    try {
      const port = await allocateFreePort();

      const setPort = await runCliAsync(iso, [
        "service",
        "set",
        "port",
        String(port),
      ]);
      assert.equal(setPort.status, 0, setPort.stderr);

      const started = await runCliAsync(iso, ["service", "start"]);
      assert.equal(started.status, 0, started.stderr);
      const baseUrl = started.stdout.trim();
      assert.equal(baseUrl, `http://127.0.0.1:${port}`);

      const pwRes = await runCliAsync(iso, ["service", "get", "password"]);
      assert.equal(pwRes.status, 0, pwRes.stderr);
      const daemonPassword = pwRes.stdout.trim();
      assert.ok(daemonPassword.length > 0);

      // 1. Loopback-only `service pair` prints pairing URL and SSH port-forward hint (no QR).
      const pair1 = await runCliAsync(iso, ["service", "pair"]);
      assert.equal(pair1.status, 0, pair1.stderr);
      assert.match(
        pair1.stdout,
        /^Open a link to connect\. Links work once and expire in 5 minutes\.\n/,
      );
      assert.match(
        pair1.stdout,
        new RegExp(`ssh -L ${port}:127\\.0\\.0\\.1:${port} <host>`),
      );
      assert.match(pair1.stdout, /atom-lite service set hostname 0\.0\.0\.0/);
      assert.doesNotMatch(pair1.stdout, /[▄▀█]/);

      const linkMatch = pair1.stdout.match(
        new RegExp(
          `(http://127\\.0\\.0\\.1:${port}/auth/connect/[A-Za-z0-9_%-]+)`,
        ),
      );
      assert.ok(linkMatch, `expected pairing link in output:\n${pair1.stdout}`);
      const pairLink = linkMatch[1]!;

      // 2. Browser GET (`Accept: text/html`) -> 302 to `/` + port-scoped HttpOnly SameSite=Lax cookie.
      const browserRes = await fetch(pairLink, {
        headers: { Accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
      });
      assert.equal(browserRes.status, 302);
      assert.equal(browserRes.headers.get("location"), "/");
      const setCookie = browserRes.headers.get("set-cookie") ?? "";
      const expectedCookieName = `atom_lite_session_${port}`;
      assert.ok(
        setCookie.startsWith(`${expectedCookieName}=`),
        `expected Set-Cookie starting with ${expectedCookieName}=, got: ${setCookie}`,
      );
      assert.match(setCookie, /;\s*HttpOnly\b/i);
      assert.match(setCookie, /;\s*SameSite=Lax\b/i);
      assert.match(setCookie, /;\s*Path=\//i);

      const cookiePair = setCookie.split(";")[0]!;
      const encodedToken = cookiePair.slice(expectedCookieName.length + 1);
      const sessionToken = decodeURIComponent(encodedToken);
      assert.match(sessionToken, /^\d+\.[A-Za-z0-9_-]+$/);
      assert.notEqual(sessionToken, daemonPassword);

      // 3. Unauthenticated `/api/info` fails (401); authenticated with session cookie succeeds (200).
      const unauthInfo = await fetch(`${baseUrl}/api/info`);
      assert.equal(unauthInfo.status, 401);

      const cookieInfo = await fetch(`${baseUrl}/api/info`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieInfo.status, 200);
      const infoJson = (await cookieInfo.json()) as {
        status: string;
        version: string;
        protocol: number;
      };
      assert.equal(infoJson.status, "ready");
      assert.equal(infoJson.version, VERSION);
      assert.equal(infoJson.protocol, 1);

      // 4. `GET /` with the session cookie embeds the signed session token (NEVER daemon password).
      const pageRes = await fetch(`${baseUrl}/`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.ok(
        html.includes(
          `window.__ATOM_TOKEN__ = ${JSON.stringify(sessionToken)}`,
        ),
        "expected index HTML to embed the signed session token",
      );
      assert.equal(
        html.includes(daemonPassword),
        false,
        "index HTML must never contain the raw daemon password",
      );
      assert.equal(
        html.includes(encodeURIComponent(daemonPassword)),
        false,
        "index HTML must never contain the URL-encoded daemon password",
      );

      // 5. Reusing the same pairing code returns 401 with exact browser message.
      const reuseBrowser = await fetch(pairLink, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      assert.equal(reuseBrowser.status, 401);
      assert.equal(await reuseBrowser.text(), PAIRING_EXPIRED_MESSAGE);

      const reuseJson = await fetch(pairLink, {
        headers: { Accept: "application/json" },
      });
      assert.equal(reuseJson.status, 401);
      const reuseErr = (await reuseJson.json()) as {
        error?: { code?: string; message?: string };
      };
      assert.equal(reuseErr.error?.code, "unauthorized");
      assert.equal(reuseErr.error?.message, PAIRING_EXPIRED_MESSAGE);

      // 6. Non-browser GET (`Accept: application/json`) returns 200 `{ token }`.
      const pair2 = await runCliAsync(iso, ["service", "pair"]);
      assert.equal(pair2.status, 0, pair2.stderr);
      const link2Match = pair2.stdout.match(
        new RegExp(
          `(http://127\\.0\\.0\\.1:${port}/auth/connect/[A-Za-z0-9_%-]+)`,
        ),
      );
      assert.ok(link2Match, `expected second pairing link:\n${pair2.stdout}`);

      const jsonPairRes = await fetch(link2Match[1]!, {
        headers: { Accept: "application/json" },
      });
      assert.equal(jsonPairRes.status, 200);
      const jsonPairBody = (await jsonPairRes.json()) as { token?: string };
      assert.match(jsonPairBody.token ?? "", /^\d+\.[A-Za-z0-9_-]+$/);
      assert.notEqual(jsonPairBody.token, daemonPassword);

      const bearerInfo = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${jsonPairBody.token}` },
      });
      assert.equal(bearerInfo.status, 200);

      // 7. `--url http://192.0.2.10:7317` includes terminal QR code and no SSH loopback hint.
      const pairQr = await runCliAsync(iso, [
        "service",
        "pair",
        "--url",
        "http://192.0.2.10:7317",
      ]);
      assert.equal(pairQr.status, 0, pairQr.stderr);
      const qrLinkMatch = pairQr.stdout.match(
        /http:\/\/192\.0\.2\.10:7317\/auth\/connect\/([A-Za-z0-9_%-]+)/,
      );
      assert.ok(qrLinkMatch, `expected custom URL link:\n${pairQr.stdout}`);
      assert.match(
        pairQr.stdout,
        /[▄▀█]/,
        `expected Unicode QR code blocks in output:\n${pairQr.stdout}`,
      );
      assert.doesNotMatch(pairQr.stdout, /ssh -L/);

      // Verify the code issued for `--url` is genuinely accepted by the running daemon.
      const qrExchange = await fetch(
        `${baseUrl}/auth/connect/${qrLinkMatch[1]!}`,
        { headers: { Accept: "application/json" } },
      );
      assert.equal(qrExchange.status, 200);

      // 8. Changing password via `service set password <new>` + `service start`
      //    invalidates the old session cookie and bearer session token (401).
      const newPassword = "rotated-service-password-e2e-2026";
      const setPw = await runCliAsync(iso, [
        "service",
        "set",
        "password",
        newPassword,
      ]);
      assert.equal(setPw.status, 0, setPw.stderr);

      const restarted = await runCliAsync(iso, ["service", "start"]);
      assert.equal(restarted.status, 0, restarted.stderr);
      assert.equal(restarted.stdout.trim(), baseUrl);

      const oldCookieAfterRotate = await fetch(`${baseUrl}/api/info`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(
        oldCookieAfterRotate.status,
        401,
        "old session cookie must be invalidated after password rotation",
      );

      const oldBearerAfterRotate = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${jsonPairBody.token}` },
      });
      assert.equal(
        oldBearerAfterRotate.status,
        401,
        "old session token must be invalidated after password rotation",
      );

      const newBasicRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: basicAuth(newPassword) },
      });
      assert.equal(newBasicRes.status, 200);
    } finally {
      cleanupIsolatedEnv(iso);
    }
  });
});
