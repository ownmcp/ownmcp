import { expect, test } from "bun:test";
import path from "node:path";
import { isolatedEnvironment } from "../test/harness.ts";
import { testEngine } from "../test/platform-engine.ts";

const lines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffered += decoder.decode(value, { stream: true });
    }
  };
};

const within = <A>(promise: Promise<A>, ms: number, what: string) =>
  Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`${what} did not happen within ${ms} ms.`)))]);

test("a supervised daemon reports its endpoint, answers each ping and stops when its stdin ends", async () => {
  const env = isolatedEnvironment();
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  try {
    await exchange(child, env);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

const exchange = async (child: Bun.Subprocess<"pipe", "pipe", "ignore">, env: Record<string, string>) => {
  const read = lines(child.stdout);
  const next = async () => {
    for (;;) {
      const line = await read();
      if (line?.startsWith("{") !== true) return line;
    }
  };
  const ready = await within(read(), 30_000, "The ready line");
  expect(ready).toStartWith("ready ");
  if (process.platform === "darwin") expect(ready?.slice("ready ".length)).toStartWith(env.HOME ?? "");
  for (const _ of [1, 2]) {
    void child.stdin.write("ping\n");
    await child.stdin.flush();
    expect(await within(next(), 10_000, "The pong")).toBe("pong");
  }
  void child.stdin.end();
  expect(await within(child.exited, 10_000, "The exit after the end of stdin")).toBe(0);
  expect(await next()).toBeUndefined();
};
