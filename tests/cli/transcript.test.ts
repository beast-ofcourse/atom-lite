import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Text,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  Transcript,
  TRANSCRIPT_MAX_CHILDREN,
  TRANSCRIPT_MAX_LINES,
  TRANSCRIPT_PRUNE_COUNT,
} from "../../dist/cli/transcript.js";

test("transcript keeps a bounded number of live children", () => {
  const t = new Transcript();
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + TRANSCRIPT_PRUNE_COUNT; i++) {
    t.add(new Text(`line ${i}`));
  }
  assert.ok(t.container.children.length <= TRANSCRIPT_MAX_CHILDREN + 1);
  assert.equal(t.hiddenCount, TRANSCRIPT_PRUNE_COUNT);
});

test("transcript collapses the oldest children behind a marker", () => {
  const t = new Transcript();
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + 10; i++) {
    t.add(new Text(`line ${i}`));
  }
  const first = t.container.children[0];
  const lines = first.render(80).join("\n");
  assert.match(
    lines,
    /earlier entries hidden \(session retains full history\)/,
  );
  const last = t.container.children[t.container.children.length - 1];
  assert.match(
    last.render(80).join("\n"),
    new RegExp(`line ${TRANSCRIPT_MAX_CHILDREN + 9}`),
  );
});

test("transcript reset clears history and pruning state", () => {
  const t = new Transcript();
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + 10; i++) {
    t.add(new Text(`line ${i}`));
  }
  assert.ok(t.hiddenCount > 0);
  t.reset();
  assert.equal(t.container.children.length, 0);
  assert.equal(t.hiddenCount, 0);
  t.add(new Text("fresh"));
  assert.equal(t.container.children.length, 1);
});

test("transcript pruning notifies the owner for every removed child", () => {
  const t = new Transcript();
  const pruned: Component[] = [];
  t.onPrune = (child) => pruned.push(child);
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + TRANSCRIPT_PRUNE_COUNT; i++) {
    t.add(new Text(`line ${i}`));
  }
  assert.equal(pruned.length, TRANSCRIPT_PRUNE_COUNT);
  assert.equal(t.wasPruned(pruned[0]), true);
});

test("transcript prunes repeatedly and updates the marker", () => {
  const t = new Transcript();
  for (
    let i = 0;
    i < TRANSCRIPT_MAX_CHILDREN + TRANSCRIPT_PRUNE_COUNT + 200;
    i++
  ) {
    t.add(new Text(`line ${i}`));
  }
  assert.ok(t.hiddenCount > TRANSCRIPT_PRUNE_COUNT);
  const marker = t.container.children[0].render(80).join("\n");
  assert.match(marker, new RegExp(`… ${t.hiddenCount} earlier entries hidden`));
});

test("transcript keeps total rendered lines bounded even with huge entries", () => {
  const t = new Transcript();
  const block = Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join("\n");
  for (let i = 0; i < 12; i++) t.add(new Text(`block ${i}\n${block}`));

  const lines = t.container.render(80);
  assert.ok(t.hiddenCount > 0);
  assert.ok(
    lines.length <= TRANSCRIPT_MAX_LINES + 2,
    `rendered ${lines.length} lines`,
  );
  assert.match(lines.join("\n"), /block 11/);
});

test("transcript trims again when a live entry grows past the line budget", () => {
  const t = new Transcript();
  const seed = Array.from({ length: 5_000 }, (_, i) => `seed ${i}`).join("\n");
  t.add(new Text(seed));
  t.container.render(80);

  const live = new Text("start");
  t.add(live);
  t.container.render(80);
  live.setText(`${seed}\nlive grew`);
  const lines = t.container.render(80);

  assert.ok(t.hiddenCount > 0);
  assert.ok(lines.length <= TRANSCRIPT_MAX_LINES + 2);
  assert.match(lines.join("\n"), /live grew/);
});

test("rewindTo drops only rows after the mark and restoreAfter puts them back in place", () => {
  const t = new Transcript();
  const earlier = new Text("earlier");
  t.add(earlier);
  const mark = t.mark();
  const firstRow = new Text("turn row 1");
  const secondRow = new Text("turn row 2");
  t.add(firstRow);
  t.add(secondRow);

  const removed = t.rewindTo(mark);
  assert.deepEqual(removed, [firstRow, secondRow]);
  assert.equal(t.container.children.length, 1);
  assert.equal(t.container.children[0], earlier);

  const notice = new Text("Undo: reverted 1 file(s)");
  t.add(notice);
  t.restoreAfter(mark, removed);
  assert.deepEqual(t.container.children, [
    earlier,
    firstRow,
    secondRow,
    notice,
  ]);
});

test("rewindTo clears an empty transcript and restoreAfter re-adds rows", () => {
  const t = new Transcript();
  const mark = t.mark();
  assert.equal(mark, undefined);
  const row = new Text("only turn");
  t.add(row);

  const removed = t.rewindTo(mark);
  assert.deepEqual(removed, [row]);
  assert.equal(t.container.children.length, 0);

  t.restoreAfter(mark, removed);
  assert.deepEqual(t.container.children, [row]);
});

test("rewindTo falls back to the survivors when the boundary row was pruned", () => {
  const t = new Transcript();
  const seed = new Text("seed");
  t.add(seed);
  const mark = t.mark();
  assert.ok(mark);
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + TRANSCRIPT_PRUNE_COUNT; i++) {
    t.add(new Text(`turn ${i}`));
  }
  assert.equal(t.container.children.includes(mark), false);

  const before = t.container.children.length;
  const removed = t.rewindTo(mark);
  assert.equal(removed.length, before - 1);
  assert.equal(t.container.children.length, 1);
  assert.match(
    t.container.children[0].render(80).join("\n"),
    /earlier entries hidden/,
  );
});

test("wasPruned distinguishes trimmed rows from rows missing after a reset", () => {
  const t = new Transcript();
  const mark = new Text("mark");
  t.add(mark);
  for (let i = 0; i < TRANSCRIPT_MAX_CHILDREN + TRANSCRIPT_PRUNE_COUNT; i++) {
    t.add(new Text(`turn ${i}`));
  }
  assert.equal(t.container.children.includes(mark), false);
  assert.equal(t.wasPruned(mark), true);

  t.reset();
  assert.equal(t.wasPruned(mark), false);
});

test("a consumed transcript press dismisses and swallows the following click before children", () => {
  const t = new Transcript();
  const seen: string[] = [];
  const child: Component = {
    render: () => ["row"],
    invalidate: () => {},
    handleMouse: (event) => {
      seen.push(event.type);
      return { handled: true };
    },
  };
  t.add(child);
  const event = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
    type,
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 40,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  });

  t.onBeforeMouseEvent = (mouse) => {
    if (mouse.type !== "press") return false;
    seen.push("dismiss");
    return true;
  };
  assert.ok(t.container.handleMouse(event("press")));
  assert.ok(t.container.handleMouse(event("click")));
  assert.deepEqual(seen, ["dismiss"]);

  t.onBeforeMouseEvent = () => false;
  assert.ok(t.container.handleMouse(event("press")));
  assert.deepEqual(seen, ["dismiss", "press"]);
});
