// web protocol: terminal sessions
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { parseClientMessage } from "../../dist/web/protocol.js";
import {
  buildRuntime,
  start,
  Client,
  waitUntil,
  openTerminal,
  attachTerminal,
  binaryFrame,
  terminalOutput,
  terminalExit,
  startLongShell,
  expectError,
  tempWorkspace,
} from "./protocol-harness.ts";

test("terminal messages validate against the strict schema", () => {
  const opened = parseClientMessage(
    JSON.stringify({ type: "terminal_open", id: "t1", cols: 80, rows: 24 }),
  );
  assert.deepEqual(opened, {
    message: { type: "terminal_open", id: "t1", cols: 80, rows: 24 },
  });
  const badInput = parseClientMessage(
    JSON.stringify({ type: "terminal_input", id: "t1", data: 4 }),
  );
  assert.ok("error" in badInput);
  if ("error" in badInput) {
    assert.match(badInput.error, /data must be a string/);
  }
  for (const frame of [
    { type: "terminal_open", id: "" },
    { type: "terminal_resize", id: "t1", cols: 0, rows: 24 },
    { type: "terminal_resize", id: "t1", cols: 80, rows: "24" },
    { type: "terminal_close", id: 7 },
  ]) {
    const result = parseClientMessage(JSON.stringify(frame));
    assert.ok("error" in result, JSON.stringify(frame));
  }
  assert.equal(
    "error" in
      parseClientMessage(
        JSON.stringify({
          type: "terminal_resize",
          id: "t1",
          cols: 80,
          rows: 24,
        }),
      ),
    false,
  );

  const attached = parseClientMessage(
    JSON.stringify({
      type: "terminal_attach",
      id: "t1",
      attachmentId: "tab-1",
      cursor: 12,
    }),
  );
  assert.deepEqual(attached, {
    message: {
      type: "terminal_attach",
      id: "t1",
      attachmentId: "tab-1",
      cursor: 12,
    },
  });
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({
        type: "terminal_detach",
        id: "t1",
        attachmentId: "tab-1",
      }),
    ),
    { message: { type: "terminal_detach", id: "t1", attachmentId: "tab-1" } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({
        type: "terminal_takeover",
        id: "t1",
        attachmentId: "tab-2",
      }),
    ),
    { message: { type: "terminal_takeover", id: "t1", attachmentId: "tab-2" } },
  );
  for (const frame of [
    { type: "terminal_attach", id: "", attachmentId: "tab-1", cursor: 0 },
    { type: "terminal_attach", id: "t1", attachmentId: "", cursor: 0 },
    { type: "terminal_attach", id: "t1", attachmentId: "tab-1", cursor: -1 },
    { type: "terminal_attach", id: "t1", attachmentId: "tab-1", cursor: 1.5 },
    { type: "terminal_detach", id: "t1" },
    { type: "terminal_takeover", id: "t1", attachmentId: 7 },
  ]) {
    const result = parseClientMessage(JSON.stringify(frame));
    assert.ok("error" in result, JSON.stringify(frame));
  }
});

test("a terminal streams output, accepts input, and exits", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openTerminal(client, "t1");
    client.send({
      type: "terminal_input",
      id: "t1",
      data: "printf 'HELLO\\n'; exit 7\r",
    });
    await terminalOutput(client, "t1", "HELLO");
    const exited = await terminalExit(client, "t1");
    assert.equal(exited.code, 7);

    client.send({ type: "terminal_input", id: "t1", data: "again" });
    const error = await client.waitForMatching((m) => m.type === "error");
    assert.match(error.message, /unknown terminal session/);
  } finally {
    client.close();
    await server.close();
  }
});

test("terminal resize validates bounds and closed sessions", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openTerminal(client, "t2", 80, 24);

    client.send({ type: "terminal_resize", id: "t2", cols: 0, rows: 24 });
    assert.match(
      (await client.waitForMatching((m) => m.type === "error")).message,
      /cols and rows/,
    );
    client.send({ type: "terminal_resize", id: "t2", cols: 80, rows: 24.5 });
    assert.match(
      (await client.waitForMatching((m) => m.type === "error")).message,
      /cols and rows/,
    );

    client.send({ type: "terminal_resize", id: "t2", cols: 100, rows: 30 });
    client.send({ type: "terminal_input", id: "t2", data: "stty size\r" });
    await terminalOutput(client, "t2", /30 100/);

    for (const message of [
      { type: "terminal_input", id: "missing", data: "x" },
      { type: "terminal_resize", id: "missing", cols: 80, rows: 24 },
      { type: "terminal_close", id: "missing" },
    ]) {
      client.send(message);
      assert.match(
        (await client.waitForMatching((m) => m.type === "error")).message,
        /unknown terminal session/,
      );
    }

    const exit = terminalExit(client, "t2");
    client.send({ type: "terminal_close", id: "t2" });
    await exit;
    client.send({ type: "terminal_resize", id: "t2", cols: 80, rows: 24 });
    assert.match(
      (await client.waitForMatching((m) => m.type === "error")).message,
      /unknown terminal session/,
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("a terminal open requires a controller, persona, and approval in any mode", async () => {
  const workspace = tempWorkspace("web-pty-guard-ws-");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await viewer.open();
    assert.equal((await viewer.waitFor("hello")).readOnly, true);

    viewer.send({ type: "terminal_open", id: "v1" });
    assert.match(
      (await viewer.waitForMatching((m) => m.type === "error")).message,
      /read-only viewer/,
    );

    client.send({ type: "terminal_open", id: "d1" });
    const request = await client.waitFor("approval_request");
    assert.equal(request.request.tool, "bash");
    client.send({ type: "approval", id: request.id, decision: "deny" });
    assert.match(
      (await client.waitForMatching((m) => m.type === "error")).message,
      /denied/,
    );
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }

  const planBuilt = buildRuntime([], { workspace });
  const planServer = await start(planBuilt, { mode: "plan" });
  const planClient = new Client(planServer.wsUrl);
  try {
    await planClient.open();
    planClient.send({ type: "terminal_open", id: "p1" });
    const planRequest = await planClient.waitFor("approval_request");
    assert.equal(planRequest.request.tool, "bash");
    planClient.send({
      type: "approval",
      id: planRequest.id,
      decision: "deny",
    });
    assert.match(
      (await planClient.waitForMatching((m) => m.type === "error")).message,
      /denied/,
    );
  } finally {
    planClient.close();
    await planServer.close();
  }

  const personaBuilt = buildRuntime([], { workspace });
  personaBuilt.runtime.setPersona({
    name: "no-shell",
    description: "",
    mode: "primary",
    permissions: { bash: { "*": "deny" } },
    body: "",
    source: "bundled",
    path: "",
  } as any);
  const personaServer = await start(personaBuilt);
  const personaClient = new Client(personaServer.wsUrl);
  try {
    await personaClient.open();
    personaClient.send({ type: "terminal_open", id: "g1" });
    assert.match(
      (await personaClient.waitForMatching((m) => m.type === "error")).message,
      /persona permissions/,
    );
  } finally {
    personaClient.close();
    await personaServer.close();
  }
});

test("terminal sessions are capped at four", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    for (let index = 0; index < 4; index += 1) {
      await openTerminal(client, `cap${index}`);
    }
    await expectError(
      client,
      () => client.send({ type: "terminal_open", id: "cap4" }),
      /at most four|cap reached/i,
    );
    const exit = terminalExit(client, "cap0");
    client.send({ type: "terminal_close", id: "cap0" });
    await exit;
    await openTerminal(client, "cap4");
  } finally {
    client.close();
    await server.close();
  }
});

test("a terminal shell starts in the workspace", async () => {
  const workspace = tempWorkspace("web-pty-cwd-ws-");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openTerminal(client, "cwd1");
    client.send({ type: "terminal_input", id: "cwd1", data: "pwd\r" });
    await terminalOutput(client, "cwd1", workspace);
  } finally {
    client.close();
    await server.close();
  }
});

test("detaching a terminal tab keeps its shell until an explicit close", async () => {
  const workspace = tempWorkspace("web-pty-close-ws-");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const pid = await startLongShell(client, workspace, "close1");
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.ok(alive());
    client.send({
      type: "terminal_detach",
      id: "close1",
      attachmentId: "close1-controller",
    });
    await waitUntil(alive, "the detached shell to stay alive");
    const attached = await attachTerminal(
      client,
      "close1",
      "close1-again",
      0,
      "controller",
    );
    assert.equal(attached.cols, 80);
    client.send({
      type: "terminal_input",
      id: "close1",
      data: "printf 'AFTER\\n'\r",
    });
    await terminalOutput(client, "close1", "AFTER");
    const exit = terminalExit(client, "close1");
    client.send({ type: "terminal_close", id: "close1" });
    await exit;
    assert.throws(() => process.kill(pid, 0));
  } finally {
    client.close();
    await server.close();
  }
});

test("closing the socket detaches its shells instead of killing them", async () => {
  const workspace = tempWorkspace("web-pty-socket-ws-");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const observer = new Client(server.wsUrl);
  try {
    await client.open();
    await observer.open();
    const pid = await startLongShell(client, workspace, "socket1");
    assert.doesNotThrow(() => process.kill(pid, 0));
    client.close();
    await waitUntil(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }, "a shell to survive its socket closing");
    await observer.waitForMatchingFrom(
      observer.messages.length,
      (message) => message.type === "control" && message.readOnly === false,
    );
    const attached = await attachTerminal(
      observer,
      "socket1",
      "socket1-next",
      0,
      "controller",
    );
    assert.equal(attached.role, "controller");
    const exit = terminalExit(observer, "socket1");
    observer.send({
      type: "terminal_input",
      id: "socket1",
      data: "done\rexit 0\r",
    });
    await exit;
    assert.throws(() => process.kill(pid, 0));
  } finally {
    client.close();
    observer.close();
    await server.close();
  }
});

test("attaching replays retained output with a cursor and a completion frame", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  const observer = new Client(server.wsUrl);
  try {
    await controller.open();
    await observer.open();
    await openTerminal(controller, "replay1");
    controller.send({
      type: "terminal_input",
      id: "replay1",
      data: "printf 'BEFORE\\n'\r",
    });
    await terminalOutput(controller, "replay1", "BEFORE");

    const before = observer.messages.length;
    const attached = await attachTerminal(observer, "replay1", "observer-1");
    assert.equal(attached.cols, 80);
    assert.equal(attached.rows, 24);
    assert.ok(attached.replayFrom >= 1);
    const replay = observer.messages
      .slice(before)
      .filter(
        (message) =>
          message.type === "terminal_output" && message.id === "replay1",
      );
    assert.ok(replay.length > 0);
    assert.ok(
      replay
        .map((message) => message.data)
        .join("")
        .includes("BEFORE"),
    );
    const cursors = replay.map((message) => message.cursor);
    assert.deepEqual(
      cursors,
      [...cursors].sort((a, b) => a - b),
      "replay frames are ordered by cursor",
    );
    assert.ok(cursors.every((cursor) => cursor <= attached.replayFrom));
    assert.ok(
      observer.messages
        .slice(before)
        .some(
          (message) =>
            message.type === "terminal_replay_complete" &&
            message.id === "replay1",
        ),
    );

    const beforeLive = observer.messages.length;
    controller.send({
      type: "terminal_input",
      id: "replay1",
      data: "printf 'AFTER\\n'\r",
    });
    await terminalOutput(observer, "replay1", "AFTER");
    const live = observer.messages
      .slice(beforeLive)
      .filter(
        (message) =>
          message.type === "terminal_output" && message.id === "replay1",
      );
    assert.ok(
      live
        .map((message) => message.data)
        .join("")
        .includes("AFTER"),
    );
    assert.ok(live.every((message) => message.cursor > attached.replayFrom));

    await expectError(
      observer,
      () =>
        observer.send({
          type: "terminal_input",
          id: "replay1",
          data: "printf 'DENIED\\n'\r",
        }),
      /another tab|controller|viewer/i,
    );
    await expectError(
      observer,
      () =>
        observer.send({
          type: "terminal_resize",
          id: "replay1",
          cols: 120,
          rows: 40,
        }),
      /another tab|controller|viewer/i,
    );
    assert.ok(
      !controller.messages.some(
        (message) =>
          message.type === "terminal_resized" && message.id === "replay1",
      ),
    );

    controller.send({
      type: "terminal_resize",
      id: "replay1",
      cols: 120,
      rows: 40,
    });
    const resized = await observer.waitForMatchingFrom(
      observer.messages.length,
      (message) =>
        message.type === "terminal_resized" &&
        message.id === "replay1" &&
        message.cols === 120 &&
        message.rows === 40,
    );
    assert.equal(resized.cols, 120);
    const canonical = await attachTerminal(
      observer,
      "replay1",
      "observer-again",
    );
    assert.equal(canonical.cols, 120);
    assert.equal(canonical.rows, 40);
  } finally {
    controller.close();
    observer.close();
    await server.close();
  }
});

test("a promoted session controller can take over a terminal", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const first = new Client(server.wsUrl);
  const second = new Client(server.wsUrl);
  try {
    await first.open();
    await second.open();
    await openTerminal(first, "take1");
    await attachTerminal(second, "take1", "second");

    await expectError(
      second,
      () =>
        second.send({
          type: "terminal_takeover",
          id: "take1",
          attachmentId: "second",
        }),
      /viewer|controller/i,
    );

    first.close();
    await second.waitForMatchingFrom(
      second.messages.length,
      (message) => message.type === "control" && message.readOnly === false,
    );
    const announcedSecond = second.waitForMatchingFrom(
      second.messages.length,
      (message) =>
        message.type === "terminal_controller_changed" &&
        message.id === "take1",
    );
    second.send({
      type: "terminal_takeover",
      id: "take1",
      attachmentId: "second",
    });
    const changeSecond = await announcedSecond;
    assert.equal(changeSecond.attachmentId, "second");

    second.send({
      type: "terminal_input",
      id: "take1",
      data: "printf 'YES\\n'\r",
    });
    await terminalOutput(second, "take1", "YES");
  } finally {
    first.close();
    second.close();
    await server.close();
  }
});

test("a read-only viewer may observe a terminal but cannot control or take it over", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await controller.open();
    await viewer.open();
    const viewerHello = await viewer.waitFor("hello");
    assert.equal(viewerHello.readOnly, true);
    assert.equal(viewerHello.writeToken, undefined);

    await openTerminal(controller, "viewer1");
    const attached = await attachTerminal(viewer, "viewer1", "viewer-attach");
    assert.equal(attached.role, "observer");

    for (const message of [
      { type: "terminal_input", id: "viewer1", data: "echo NO\r" },
      { type: "terminal_resize", id: "viewer1", cols: 120, rows: 40 },
      { type: "terminal_close", id: "viewer1" },
      {
        type: "terminal_takeover",
        id: "viewer1",
        attachmentId: "viewer-attach",
      },
    ]) {
      await expectError(
        viewer,
        () => viewer.send(message),
        /viewer|controller/i,
      );
    }

    controller.send({
      type: "terminal_input",
      id: "viewer1",
      data: "printf 'STILL_MINE\\n'\r",
    });
    await terminalOutput(viewer, "viewer1", "STILL_MINE");
  } finally {
    viewer.close();
    controller.close();
    await server.close();
  }
});

test("binary input frames carry the shell id, canonical size, and validate bounds", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const observer = new Client(server.wsUrl);
  try {
    await client.open();
    await observer.open();
    await openTerminal(client, "bin1", 100, 30);
    client.sendBinary(binaryFrame(100, 30, "bin1", "stty size\r"));
    await terminalOutput(client, "bin1", /30 100/);

    await expectError(
      client,
      () => client.sendBinary(binaryFrame(80, 24, "bin1", "x")),
      /canonical terminal size/,
    );
    await expectError(
      client,
      () => client.sendBinary(binaryFrame(0, 30, "bin1", "x")),
      /between 1 and 1000/,
    );
    await expectError(
      client,
      () => client.sendBinary(binaryFrame(100, 1001, "bin1", "x")),
      /between 1 and 1000/,
    );
    await expectError(
      client,
      () => client.sendBinary(Buffer.alloc(4)),
      /too short/,
    );
    await expectError(
      client,
      () => {
        const frame = binaryFrame(100, 30, "bin1", "x");
        frame[0] = 0;
        client.sendBinary(frame);
      },
      /unsupported binary frame type/,
    );
    await expectError(
      client,
      () =>
        client.sendBinary(binaryFrame(100, 30, "bin1", Buffer.alloc(65_537))),
      /out of bounds/,
    );
    await expectError(
      client,
      () =>
        client.sendBinary(
          binaryFrame(100, 30, "bin1", Buffer.from([0xff, 0xfe])),
        ),
      /utf-8/,
    );
    await expectError(
      client,
      () => client.sendBinary(binaryFrame(100, 30, "missing", "x")),
      /unknown terminal session/,
    );

    await attachTerminal(observer, "bin1", "bin-observer");
    await expectError(
      observer,
      () => observer.sendBinary(binaryFrame(100, 30, "bin1", "x")),
      /another tab|controller|viewer/i,
    );
  } finally {
    client.close();
    observer.close();
    await server.close();
  }
});

test("two controller attachments on one socket route binary input by shell id", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openTerminal(client, "route-a", 80, 24, "attach-a");
    await openTerminal(client, "route-b", 80, 24, "attach-b");
    client.sendBinary(binaryFrame(80, 24, "route-a", "printf 'ONLY_A\\n'\r"));
    client.sendBinary(binaryFrame(80, 24, "route-b", "printf 'ONLY_B\\n'\r"));
    await terminalOutput(client, "route-a", "ONLY_A");
    await terminalOutput(client, "route-b", "ONLY_B");
    for (const message of client.messages) {
      if (message.type !== "terminal_output") continue;
      if (message.id === "route-a") assert.ok(!message.data.includes("ONLY_B"));
      if (message.id === "route-b") assert.ok(!message.data.includes("ONLY_A"));
    }
  } finally {
    client.close();
    await server.close();
  }
});

test("a reattach reports the exit of a shell that ended while detached", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const late = new Client(server.wsUrl);
  try {
    await client.open();
    await late.open();
    await openTerminal(client, "exit1");
    const exit = terminalExit(client, "exit1");
    client.send({ type: "terminal_input", id: "exit1", data: "exit 3\r" });
    assert.equal((await exit).code, 3);

    const before = late.messages.length;
    const attached = await attachTerminal(late, "exit1", "late1");
    assert.equal(attached.role, "observer");
    const reported = await late.waitForMatchingFrom(
      before,
      (message) => message.type === "terminal_exited" && message.id === "exit1",
    );
    assert.equal(reported.code, 3);
    await expectError(
      late,
      () => late.send({ type: "terminal_input", id: "exit1", data: "x" }),
      /unknown terminal session/,
    );
  } finally {
    client.close();
    late.close();
    await server.close();
  }
});

test("server shutdown kills every shell", async () => {
  const workspace = tempWorkspace("web-pty-shutdown-ws-");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const observer = new Client(server.wsUrl);
  try {
    await client.open();
    await observer.open();
    const pid = await startLongShell(client, workspace, "shutdown1");
    assert.doesNotThrow(() => process.kill(pid, 0));
    await attachTerminal(observer, "shutdown1", "shutdown-observer");
    const exit = terminalExit(observer, "shutdown1");
    const closing = server.close();
    await exit;
    await closing;
    assert.throws(() => process.kill(pid, 0));
  } finally {
    client.close();
    observer.close();
    await server.close();
  }
});

test("terminal replay is bounded while live output continues", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const bystander = new Client(server.wsUrl);
  try {
    await client.open();
    await bystander.open();
    await openTerminal(client, "capped1");
    const exit = terminalExit(client, "capped1");
    client.send({
      type: "terminal_input",
      id: "capped1",
      data: "yes 0123456789 | head -c 70000; exit 0\r",
    });
    await exit;
    const sent = client.messages
      .filter((m) => m.type === "terminal_output" && m.id === "capped1")
      .reduce((total, m) => total + m.data.length, 0);
    assert.ok(sent >= 70_000, `${sent} characters sent`);
    assert.ok(
      client.messages.some(
        (m) => m.type === "error" && /output limit/.test(m.message),
      ),
    );

    const late = new Client(server.wsUrl);
    await late.open();
    const before = late.messages.length;
    const attached = await attachTerminal(late, "capped1", "capped-late");
    assert.equal(attached.capped, true);
    const replay = late.messages
      .slice(before)
      .filter((m) => m.type === "terminal_output" && m.id === "capped1")
      .reduce((total, m) => total + m.data.length, 0);
    assert.ok(replay <= 64_000, `${replay} replay characters`);
    late.close();
    assert.ok(
      !bystander.messages.some((m) => m.type === "error" && m.id === "capped1"),
    );
  } finally {
    client.close();
    bystander.close();
    await server.close();
  }
});

test("controller changes and exits reach only attachments of that shell", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const first = new Client(server.wsUrl);
  const second = new Client(server.wsUrl);
  const other = new Client(server.wsUrl);
  try {
    await first.open();
    await second.open();
    await other.open();
    await openTerminal(first, "scope1");
    await openTerminal(first, "scope2");
    await attachTerminal(second, "scope1", "scope-observer");
    await attachTerminal(first, "scope1", "scope1-observer");

    const changeFirst = first.waitForMatchingFrom(
      first.messages.length,
      (message) =>
        message.type === "terminal_controller_changed" &&
        message.id === "scope1",
    );
    const changeSecond = second.waitForMatchingFrom(
      second.messages.length,
      (message) =>
        message.type === "terminal_controller_changed" &&
        message.id === "scope1",
    );
    first.send({
      type: "terminal_takeover",
      id: "scope1",
      attachmentId: "scope1-observer",
    });
    await Promise.all([changeFirst, changeSecond]);

    const exit = terminalExit(second, "scope1");
    first.send({ type: "terminal_close", id: "scope1" });
    await exit;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const scoped = (message: any) =>
      (message.type === "terminal_controller_changed" ||
        message.type === "terminal_exited") &&
      message.id === "scope1";
    assert.ok(!other.messages.some(scoped));
    assert.ok(first.messages.some(scoped));
    assert.ok(second.messages.some(scoped));
  } finally {
    first.close();
    second.close();
    other.close();
    await server.close();
  }
});
