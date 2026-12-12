const answer = require("./src/answer");
if (answer() !== 42) {
  console.error("fail", answer());
  process.exit(1);
}
console.log("pass");
