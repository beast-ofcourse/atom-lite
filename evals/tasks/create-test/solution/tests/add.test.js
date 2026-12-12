const { test } = require("node:test");
const assert = require("node:assert/strict");
const { add } = require("../src/add.js");

test("add sums numbers", () => {
  assert.equal(add(1, 2), 3);
});
