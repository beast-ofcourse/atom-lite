import { test } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@earendil-works/pi-tui";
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
