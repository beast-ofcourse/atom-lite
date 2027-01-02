import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const browser = [
  process.env.BRAVE_BROWSER,
  "/usr/bin/brave-browser",
  "/usr/bin/brave-browser-stable",
  "/opt/brave.com/brave/brave",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
]
  .filter(Boolean)
  .find((candidate) => existsSync(candidate));

function bundledSubagents() {
  const reducer = JSON.stringify(
    `data:text/javascript;base64,${Buffer.from(
      readFileSync(new URL("../../web/transcript-reducer.js", import.meta.url)),
    ).toString("base64")}`,
  );
  const source = readFileSync(
    new URL("../../web/subagents.js", import.meta.url),
    "utf8",
  ).replace('"./transcript-reducer.js"', reducer);
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

/** Read the browser-owned local debugging port, then discard diagnostics. */
async function launchBrave(profile) {
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Brave debugging endpoint did not start")),
      15000,
    );
    const onData = (data) => {
      const match = String(data).match(
        /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/,
      );
      if (!match) return;
      clearTimeout(timer);
      child.stderr.off("data", onData);
      child.stderr.resume();
      resolve({ child, port: Number(match[1]) });
    };
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Brave exited before debugging started: ${code}`));
    });
    child.stderr.on("data", onData);
  });
}

async function stopBrave(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  // A browser can have descendants: close its own process group, not another
  // running browser or the test runner. Wait for the launcher to actually exit.
  const stop = (signal) => {
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      // The process already exited between the status check and signal.
    }
  };
  stop("SIGTERM");
  try {
    await Promise.race([
      exited,
      import("node:timers/promises").then(({ setTimeout }) =>
        setTimeout(2000, undefined, { ref: false }),
      ),
    ]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      stop("SIGKILL");
      await exited;
    }
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const msg = JSON.parse(data);
    const deferred = pending.get(msg.id);
    if (!deferred) return;
    pending.delete(msg.id);
    if (msg.error) deferred.reject(new Error(msg.error.message));
    else deferred.resolve(msg.result);
  });
  return {
    socket,
    evaluate(expression) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(
          JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
    },
  };
}

const sourceUrl = bundledSubagents();
const probe = `(async () => {
  const mod = await import(${JSON.stringify(sourceUrl)});
  const stage = document.createElement("div");
  document.body.append(stage);
  const expanded = new Set();
  const snapshot = () => ({ state: { taskId: "task-1", entries: [
    { kind: "thinking", text: "partial" },
    { kind: "tool", toolCallId: "call-1", name: "read", args: { path: "a" }, status: "running", output: "before" },
    { kind: "assistant", text: "draft" }
  ] } });
  const html = (text) => '<button class="markdown-control" type="button">Run ' + text + '</button>';
  mod.renderSubagentEntries(stage, snapshot(), { renderMarkdown: html }, expanded);
  const details = stage.querySelector(".sa-thinking-block");
  const summary = details.querySelector("summary");
  details.open = false;
  summary.focus();
  const tool = stage.querySelector(".sa-tool");
  tool.open = false;
  const control = stage.querySelector(".markdown-control");
  const changed = snapshot();
  changed.state.entries[0].text = "complete";
  changed.state.entries[1].output = "after";
  control.focus();
  mod.renderSubagentEntries(stage, changed, { renderMarkdown: html }, expanded);
  const result = {
    sameSummary: summary === stage.querySelector("summary"),
    sameTool: tool === stage.querySelector(".sa-tool"),
    sameControl: control === stage.querySelector(".markdown-control"),
    thinkingCollapsed: !details.open,
    toolCollapsed: !tool.open,
    focusRetained: document.activeElement === control,
    contentUpdated: stage.querySelector(".sa-tool-output").textContent === "after"
  };
  const panel = mod.createSubagentsPane({ getReadOnly: () => false, send: () => {}, renderMarkdown: html });
  document.body.append(panel.element);
  const view = () => [{ id: "task-1", status: "running", title: "Task", agent: "a", model: "m", startedAt: 1 }];
  mod.setSubagentViews(view());
  await new Promise((resolve) => setTimeout(resolve, 70));
  const stop = panel.element.querySelector(".sa-stop");
  stop?.focus();
  mod.setSubagentViews(view());
  await new Promise((resolve) => setTimeout(resolve, 70));
  result.rosterFocusRetained = !!stop && stop === panel.element.querySelector(".sa-stop") && document.activeElement === stop;
  panel.destroy();
  stage.remove();
  return result;
})()`;

test(
  "live subagent updates preserve real browser focus and expansion state",
  { skip: !browser, timeout: 30000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), "atom-brave-subagents-"));
    const { child, port } = await launchBrave(profile);
    t.after(async () => {
      await stopBrave(child);
      rmSync(profile, { recursive: true, force: true });
    });
    const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) =>
      r.json(),
    );
    const client = await connect(tabs[0].webSocketDebuggerUrl);
    t.after(() => client.socket.close());
    const response = await client.evaluate(probe);
    assert.equal(response.exceptionDetails, undefined);
    assert.deepEqual(response.result.value, {
      sameSummary: true,
      sameTool: true,
      sameControl: true,
      thinkingCollapsed: true,
      toolCollapsed: true,
      focusRetained: true,
      contentUpdated: true,
      rosterFocusRetained: true,
    });
  },
);
