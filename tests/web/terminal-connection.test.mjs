import { test } from "node:test";
import assert from "node:assert/strict";
import { createTerminalConnection } from "../../web/terminal-connection.js";

async function drain(step) {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
    step();
  }
}

test("retry restores the writer and reaches the live state", async () => {
  const sent = [];
  const states = [];
  const written = [];
  let activeDone = null;

  const connection = createTerminalConnection({
    id: "shell-1",
    attachmentId: "att-1",
    resume: true,
    write(data, done) {
      written.push(data);
      activeDone = done;
    },
    applySize() {},
    sendInput() {},
    sendText(message) {
      sent.push(message.type);
    },
    onState(value) {
      states.push(value);
    },
  });

  connection.handleMessage({
    type: "terminal_attached",
    id: "shell-1",
    role: "controller",
    cols: 80,
    rows: 24,
  });
  connection.handleMessage({
    type: "terminal_output",
    id: "shell-1",
    data: "BEFORE",
    cursor: 1,
  });
  await drain(() => {
    const done = activeDone;
    activeDone = null;
    done?.();
  });
  assert.ok(written.includes("BEFORE"));

  connection.retry();
  assert.equal(sent.at(-1), "terminal_attach");
  connection.handleMessage({
    type: "terminal_attached",
    id: "shell-1",
    role: "controller",
    cols: 80,
    rows: 24,
  });
  connection.handleMessage({
    type: "terminal_output",
    id: "shell-1",
    data: "AFTER",
    cursor: 1,
  });
  connection.handleMessage({
    type: "terminal_replay_complete",
    id: "shell-1",
  });
  await drain(() => {
    const done = activeDone;
    activeDone = null;
    done?.();
  });

  assert.ok(written.includes("AFTER"), "replay after retry is written");
  assert.equal(states.at(-1), "live", "pane leaves the restoring state");
  connection.dispose();
});
