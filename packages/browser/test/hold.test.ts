import { expect, test } from "bun:test";
import { suspendUntil } from "./hold.ts";

test.skipIf(process.platform === "win32")("a process that does not count as standing in time goes on after the error", async () => {
  await using echo = Bun.spawn(["cat"], { stdin: "pipe", stdout: "pipe" });
  expect(() => suspendUntil(() => false, 50)(echo.pid)).toThrow("still runs");
  echo.stdin.write("on");
  await echo.stdin.end();
  expect(await new Response(echo.stdout).text()).toBe("on");
});
