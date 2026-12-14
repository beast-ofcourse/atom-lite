// Spec: .scratch/web-edit-rerun-voice-dictation/spec.md — voice dictation.
// Pins caret-anchored composition: interim replaces only its own segment,
// finals accumulate without duplication, suffix after anchor survives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { replaceSpeechSegment, speechSegment } from "../../web/speech-text.js";

test("interim text inserts at the caret anchor with suffix preserved", () => {
  const r = replaceSpeechSegment("fix the bug", 8, 0, "login ");
  assert.equal(r.value, "fix the login bug");
  assert.equal(r.segmentLength, 6);
});

test("successive interim updates replace only the interim segment", () => {
  const first = replaceSpeechSegment("fix the bug", 8, 0, "log");
  const second = replaceSpeechSegment(
    first.value,
    8,
    first.segmentLength,
    "login ",
  );
  assert.equal(second.value, "fix the login bug");
  assert.equal(second.segmentLength, 6);
});

test("final accumulation replaces interim without duplication", () => {
  const interim = replaceSpeechSegment("say:  done", 5, 0, "hel");
  assert.equal(interim.value, "say: hel done");
  const segment = speechSegment("hello ", "");
  const fin = replaceSpeechSegment(
    interim.value,
    5,
    interim.segmentLength,
    segment,
  );
  assert.equal(fin.value, "say: hello  done");
});

test("dictation at end appends; empty segment is a no-op replace", () => {
  const appended = replaceSpeechSegment("draft", 5, 0, " more");
  assert.equal(appended.value, "draft more");
  const cleared = replaceSpeechSegment(
    appended.value,
    5,
    appended.segmentLength,
    "",
  );
  assert.equal(cleared.value, "draft");
  assert.equal(cleared.segmentLength, 0);
});

test("anchor and segment length are clamped to the value", () => {
  const beyond = replaceSpeechSegment("abc", 99, 0, "d");
  assert.equal(beyond.value, "abcd");
  const overlong = replaceSpeechSegment("abcdef", 2, 99, "X");
  assert.equal(overlong.value, "abX");
  assert.equal(overlong.segmentLength, 1);
});

test("speechSegment joins final and interim exactly once", () => {
  assert.equal(speechSegment("hello ", "wor"), "hello wor");
  assert.equal(speechSegment("", ""), "");
  assert.equal(speechSegment("done ", ""), "done ");
});
