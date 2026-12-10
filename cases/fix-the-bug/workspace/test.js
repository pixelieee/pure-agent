const assert = require("assert");
const { median } = require("./stats.js");

assert.strictEqual(median([3, 1, 2]), 2);
assert.strictEqual(median([1, 2, 3, 4]), 2.5);
assert.strictEqual(median([10, 9, 100, 1]), 9.5);
console.log("ok");
