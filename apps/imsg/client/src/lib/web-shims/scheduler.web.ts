/**
 * React's scheduler wakes itself through one channel it makes at the start, or through `setImmediate` where there is one.
 * It looks for that while its code runs, so it finds ours then. Nobody else does: react-native-web's animations and the
 * gesture library would take a global one too.
 */
const { wakeSoon } = require("../wake-soon") as typeof import("../wake-soon");

const scope = globalThis as { setImmediate?: unknown };
const theirs = Object.getOwnPropertyDescriptor(scope, "setImmediate");
Object.defineProperty(scope, "setImmediate", { configurable: true, writable: true, value: wakeSoon });
module.exports = require("scheduler/index.js");
if (theirs) Object.defineProperty(scope, "setImmediate", theirs);
else delete scope.setImmediate;
