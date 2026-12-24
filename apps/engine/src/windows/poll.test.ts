import { expect, test } from "bun:test";
import { poll } from "./poll.ts";

test("a check that throws ends its own operation as failed, and the other operations go on", async () => {
  const events: string[] = [];
  const ended = Promise.withResolvers<void>();
  let asked = 0;
  poll(
    () => {
      events.push("asked the broken one");
      throw new Error("broken");
    },
    () => void events.push("the broken one failed"),
  );
  poll(
    () => {
      asked += 1;
      if (asked < 3) return false;
      ended.resolve();
      return true;
    },
    () => void events.push("the other one failed"),
  );
  await ended.promise;
  expect(events).toEqual(["asked the broken one", "the broken one failed"]);
});
