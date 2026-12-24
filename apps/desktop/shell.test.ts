import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { allowEngineFront } from "./src/lib/shell.ts";

const before = Object.getOwnPropertyDescriptor(globalThis, "window");

afterEach(() => {
  clearMocks();
  if (before === undefined) Reflect.deleteProperty(globalThis, "window");
  else Object.defineProperty(globalThis, "window", before);
});

const pressed = async (answer: () => null | Promise<null>) => {
  Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
  const sent: Array<string> = [];
  mockIPC(async (command) => {
    const answered = await answer();
    sent.push(command);
    return answered;
  });
  await allowEngineFront();
  sent.push("account connect");
  return sent;
};

test("the engine gets the right to the front before the action of a press goes out", async () => {
  expect(await pressed(() => Bun.sleep(20).then(() => null))).toEqual(["engine_front", "account connect"]);
});

test("the action of a press goes out when the app refuses the right to the front", async () => {
  expect(await pressed(() => Promise.reject(new Error("refused")))).toEqual(["account connect"]);
});
