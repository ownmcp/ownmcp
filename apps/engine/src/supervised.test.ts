import { expect, test } from "bun:test";
import path from "node:path";
import { isolatedEnvironment } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { testEngine } from "../test/platform-engine.ts";
import { forget, hear } from "../test/process-errors.ts";

const within = <A>(promise: Promise<A>, ms: number, what: string) =>
  Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`${what} did not happen within ${ms} ms.`)))]);

test("a supervised daemon reports its endpoint, answers each ping and stops when its stdin ends", async () => {
  const env = isolatedEnvironment();
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  void hear("engine", child.stderr);
  try {
    await exchange(child, env);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
    forget();
  }
});

const exchange = async (child: Bun.Subprocess<"pipe", "pipe", "pipe">, env: Record<string, string>) => {
  const read = lines(child.stdout);
  const next = async () => {
    for (;;) {
      const line = await read();
      if (line?.startsWith("{") !== true) return line;
    }
  };
  const where = await readyEndpoint(read);
  if (process.platform === "darwin") expect(where).toStartWith(env.HOME ?? "");
  for (const _ of [1, 2]) {
    void child.stdin.write("ping\n");
    await child.stdin.flush();
    expect(await within(next(), 10_000, "The pong")).toBe("pong");
  }
  void child.stdin.end();
  expect(await within(child.exited, 10_000, "The exit after the end of stdin")).toBe(0);
  expect(await next()).toBeUndefined();
};
