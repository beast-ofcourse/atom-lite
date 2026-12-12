const { join } = require("node:path");
const { getDisplayName } = require(join(process.cwd(), "user.js"));
let ok = true;
if (getDisplayName(null) !== "Anonymous") {
  console.error("null case failed");
  ok = false;
}
if (getDisplayName(undefined) !== "Anonymous") {
  console.error("undefined case failed");
  ok = false;
}
if (getDisplayName({ name: "Ada" }) !== "Ada") {
  console.error("name case failed");
  ok = false;
}
process.exit(ok ? 0 : 1);
