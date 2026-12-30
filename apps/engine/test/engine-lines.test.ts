import { afterEach, expect, test } from "bun:test";
import { lines, readyEndpoint } from "./engine-lines.ts";
import { forget, hear } from "./process-errors.ts";

afterEach(forget);

const ping = `${JSON.stringify({ jsonrpc: "2.0", method: "@effect/rpc/Ping" })}\n`;

const engine = (script: string) => {
  const child = Bun.spawn([process.execPath, "-e", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  void hear("engine", child.stderr);
  return lines(child.stdout);
};

const says = (...parts: readonly string[]) => parts.map((part) => `await Bun.write(Bun.stdout, ${JSON.stringify(part)}); await Bun.sleep(20);`).join("\n");

test("an engine that pings the app before it is ready is ready with its endpoint, and its later lines follow", async () => {
  const next = engine(says(ping, ping.slice(0, 9), `${ping.slice(9)}ready /run/en`, "gine.sock\npong\n"));
  expect(await readyEndpoint(next)).toBe("/run/engine.sock");
  expect([await next(), await next()]).toEqual(["pong", undefined]);
});

test("an engine that ends before it is ready fails with what it wrote to stderr", async () => {
  const next = engine(`${says(ping)} console.error("the store is locked"); process.exit(1);`);
  await expect(readyEndpoint(next)).rejects.toThrow(/^The engine ended before it was ready\.\nengine: the store is locked$/u);
});

test("an engine that announces something else fails with that line", async () => {
  await expect(readyEndpoint(engine(says("listening\n")))).rejects.toThrow(/^The engine announced listening\./u);
});
