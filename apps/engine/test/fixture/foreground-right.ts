import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { foreground } from "../../../../packages/browser/test/foreground.ts";
import { pipeOf } from "../../src/endpoint.ts";
import { connect } from "../../src/transport.ts";
import { currentUserSid } from "../../src/windows/pipe.ts";

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const started = (script: string, ...args: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, script), ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  cleanups.push(() => {
    child.kill();
    return child.exited;
  });
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  return { pid: child.pid, stdin: child.stdin, line: async () => (await lines.read()).value?.trim() };
};

test.skipIf(process.platform !== "win32")("an app that asks once stays behind the app that the person clicked and that gave the engine the right to the front, from the first connection that the engine can take", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-foreground-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const release = path.join(directory, "release");
  const name = `ownmcp-test-${crypto.randomUUID()}`;
  const asking = started("../asking-app-win32.ts");
  expect(await asking.line()).toBe("ready");
  const engine = started("../held-pipe-engine.ts", name, release);
  const endpoint = pipeOf(name, currentUserSid());
  for (;;) {
    const duplex = await Effect.runPromise(connect(endpoint));
    if (duplex !== "absent") {
      cleanups.push(duplex.destroy);
      break;
    }
    await Bun.sleep(20);
  }
  const clicked = started("../../../../packages/browser/test/other-app-win32.ts", String(engine.pid));
  expect(JSON.parse((await clicked.line()) ?? "")).toEqual({ front: true, allowed: true });
  void asking.stdin.write("ask\n");
  void asking.stdin.flush();
  const answer = await asking.line();
  const front = (await foreground())();
  writeFileSync(release, "");
  expect({ answer, front: front.endsWith(`:${clicked.pid}`) }).toEqual({ answer: "refused", front: true });
});
