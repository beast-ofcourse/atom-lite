// Reason: bug M8 (major bug audit) - the pipe terminal had no 'error'
// listeners on stdin/stdout/stderr and wrote to stdin without checking
// writableEnded/writable, so an EPIPE after the shell exited crashed the
// server as an uncaught exception.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createPipeTerminal } from "../../dist/web/terminal-process.js";

function fakeChild() {
  const child: any = new EventEmitter();
  child.pid = 1234;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = [] as Array<string | undefined>;
  child.kill = (signal?: string) => {
    child.killed.push(signal);
    return true;
  };
  child.writes = [] as string[];
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk: any, ...args: any[]) => {
    child.writes.push(String(chunk));
    return write(chunk, ...args);
  };
  return child;
}

function pipeTerminal(child: any) {
  return createPipeTerminal(
    "/bin/sh",
    { cwd: process.cwd(), env: {} },
    (() => child) as any,
  );
}

test("stream errors become one terminal exit instead of a crash", () => {
  const child = fakeChild();
  const terminal = pipeTerminal(child);
  const exits: number[] = [];
  terminal.onExit((code) => exits.push(code));

  child.stdin.emit("error", new Error("EPIPE"));
  child.stdout.emit("error", new Error("read ECONNRESET"));
  child.stderr.emit("error", new Error("read ECONNRESET"));

  assert.deepEqual(exits, [-1], "onExit fires once for all stream errors");
});

test("writes after exit, stdin end, or destruction are ignored", () => {
  const exitedChild = fakeChild();
  const exited = pipeTerminal(exitedChild);
  exited.onExit(() => {});
  exitedChild.emit("exit", 0);
  exited.write("after exit");
  assert.deepEqual(exitedChild.writes, []);

  const endedChild = fakeChild();
  const ended = pipeTerminal(endedChild);
  ended.write("\u0004");
  assert.equal(endedChild.stdin.writableEnded, true);
  ended.write("after end");
  assert.deepEqual(endedChild.writes, []);

  const destroyedChild = fakeChild();
  const destroyed = pipeTerminal(destroyedChild);
  destroyedChild.stdin.destroy();
  destroyed.write("after destroy");
  assert.deepEqual(destroyedChild.writes, []);
});

test("a synchronous stdin write failure is reported as exit", () => {
  const child = fakeChild();
  child.stdin.write = () => {
    throw new Error("EPIPE");
  };
  const terminal = pipeTerminal(child);
  const exits: number[] = [];
  terminal.onExit((code) => exits.push(code));

  assert.doesNotThrow(() => terminal.write("boom"));
  assert.deepEqual(exits, [-1]);
});

test("writing after kill stays safe", () => {
  const child = fakeChild();
  const terminal = pipeTerminal(child);
  terminal.onExit(() => {});

  terminal.kill();
  assert.deepEqual(child.killed, ["SIGTERM"]);
  assert.doesNotThrow(() => terminal.write("still writing"));
});
