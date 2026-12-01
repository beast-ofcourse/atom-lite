import { test } from "node:test";
import assert from "node:assert/strict";
import { isEditableTarget, isTypeToFocusKey } from "../../web/dom.js";

function keyEvent(overrides = {}) {
  return {
    key: "a",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: { tagName: "BODY", closest: () => null },
    ...overrides,
  };
}

test("printable character outside editables triggers type-to-focus", () => {
  assert.equal(isTypeToFocusKey(keyEvent()), true);
  assert.equal(isTypeToFocusKey(keyEvent({ key: "A" })), true);
  assert.equal(isTypeToFocusKey(keyEvent({ key: " " })), true);
  assert.equal(isTypeToFocusKey(keyEvent({ key: "/" })), true);
  assert.equal(isTypeToFocusKey(keyEvent({ key: "é" })), true);
});

test("non-printable keys do not trigger type-to-focus", () => {
  for (const key of [
    "Enter",
    "Tab",
    "Escape",
    "Backspace",
    "Delete",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "F1",
    "Shift",
    "Control",
    "Alt",
    "Meta",
    "CapsLock",
    "Dead",
    "Process",
    "Unidentified",
  ]) {
    assert.equal(isTypeToFocusKey(keyEvent({ key })), false, key);
  }
});

test("modifier combos do not trigger type-to-focus", () => {
  assert.equal(isTypeToFocusKey(keyEvent({ ctrlKey: true })), false);
  assert.equal(isTypeToFocusKey(keyEvent({ metaKey: true })), false);
  assert.equal(isTypeToFocusKey(keyEvent({ altKey: true })), false);
});

test("IME composition and already-prevented keys do not trigger", () => {
  assert.equal(isTypeToFocusKey(keyEvent({ isComposing: true })), false);
  assert.equal(isTypeToFocusKey(keyEvent({ defaultPrevented: true })), false);
});

test("editable targets do not trigger type-to-focus", () => {
  const editables = [
    { tagName: "INPUT", closest: () => null },
    { tagName: "TEXTAREA", closest: () => null },
    { tagName: "SELECT", closest: () => null },
    { tagName: "DIV", isContentEditable: true, closest: () => null },
    { tagName: "SPAN", closest: (sel) => (sel.includes("input") ? {} : null) },
  ];
  for (const target of editables) {
    assert.equal(isTypeToFocusKey(keyEvent({ target })), false);
    assert.equal(isEditableTarget(target), true);
  }
});

test("non-editable targets are not editable", () => {
  assert.equal(isEditableTarget(null), false);
  assert.equal(isEditableTarget(undefined), false);
  assert.equal(
    isEditableTarget({ tagName: "BODY", closest: () => null }),
    false,
  );
  assert.equal(
    isEditableTarget({ tagName: "BUTTON", closest: () => null }),
    false,
  );
});

test("space does not steal button activation", () => {
  const button = {
    tagName: "BUTTON",
    closest: (selector) => (selector.includes("button") ? {} : null),
  };
  assert.equal(isTypeToFocusKey(keyEvent({ key: " ", target: button })), false);
  assert.equal(isTypeToFocusKey(keyEvent({ key: "a", target: button })), true);
});
