import { expect, test } from "bun:test";
import { clearRetiredKeys } from "./web-store";

test("what earlier versions left readable is removed, and nothing else is", () => {
  const data = new Map([
    ["imsg.chatSnapshot.v1", "{\"chats\":[\"readable\"]}"],
    ["imsg.threadCache.v1", "{\"readable\":\"text\"}"],
    ["comma.sideBySide.v1", "{\"version\":1}"],
    ["imsg.pendingSend.v1:send-1", "an unsent message"],
  ]);
  clearRetiredKeys({ removeItem: (key) => void data.delete(key) });
  expect([...data.keys()]).toEqual(["comma.sideBySide.v1", "imsg.pendingSend.v1:send-1"]);
});

test("storage that refuses is left alone", () => {
  expect(() => clearRetiredKeys({ removeItem: () => { throw new Error("SecurityError"); } })).not.toThrow();
});
