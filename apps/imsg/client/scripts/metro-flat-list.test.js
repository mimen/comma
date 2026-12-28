const { expect, test } = require("bun:test");
const path = require("node:path");
const config = require("../metro.config");

const FLAT_LIST = path.resolve(__dirname, "../node_modules/react-native-web/dist/exports/FlatList/index.js");
const LIBRARY = path.resolve(__dirname, "../node_modules/react-native-gesture-handler/lib/module");

/** Which file `from` gets when it asks for the toolkit's list. */
function listFor(from, platform) {
  const resolveRequest = (_context, name) => ({ type: "sourceFile", filePath: path.isAbsolute(name) ? name : FLAT_LIST });
  return path.basename(config.resolver.resolveRequest({ originModulePath: from, resolveRequest }, "react-native-web/dist/exports/FlatList", platform).filePath);
}

test("only the gesture library's one question about lists gets the stand-in, and only on the web", () => {
  expect(listFor(`${LIBRARY}/findNodeHandle.web.js`, "web")).toBe("flat-list-check.web.ts");
  expect(listFor(`${LIBRARY}/findNodeHandle.web.js`, "ios")).toBe("index.js");
  expect(listFor(`${LIBRARY}/findNodeHandle.js`, "ios")).toBe("index.js");
  expect(listFor(`${LIBRARY}/components/GestureComponents.web.js`, "web")).toBe("index.js");
  expect(listFor(path.resolve(__dirname, "../src/components/toolkit-list.web.ts"), "web")).toBe("index.js");
});
