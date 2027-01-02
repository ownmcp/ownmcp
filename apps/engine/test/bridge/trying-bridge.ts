import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { Effect, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";

export type Tries = { readonly tree: string; readonly other: string; readonly key: string; readonly declared: readonly [string, number]; readonly undeclared: readonly [string, number]; readonly otherPort: readonly [string, number]; readonly outside: readonly [string, number] };

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : String(error).slice(0, 80));
const attempt = async (work: () => unknown) => {
  try {
    await work();
    return "yes";
  } catch (error) {
    return codeOf(error);
  }
};
const connects = ([host, port]: readonly [string, number]) =>
  attempt(
    () =>
      new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host, port, timeout: 5000 });
        socket.on("connect", () => (socket.destroy(), resolve()));
        socket.on("timeout", () => (socket.destroy(), reject(new Error("timeout"))));
        socket.on("error", reject);
      }),
  );

export const tryingBridge = (tries: Tries): Bridge => ({
  ...chatBridge,
  connect: (host) =>
    Effect.promise(async () => {
      const own = path.join(host.directory, "own.txt");
      const found = {
        ownFolder: await attempt(() => (writeFileSync(own, "1"), readFileSync(own))),
        ownTreeRead: await attempt(() => readFileSync(path.join(tries.tree, "bridge.ts"))),
        ownTreeWrite: await attempt(() => writeFileSync(path.join(tries.tree, "late.ts"), "1")),
        otherAccount: await attempt(() => readFileSync(tries.other)),
        keyInHome: await attempt(() => readFileSync(tries.key)),
        childRuns: await attempt(() => {
          const child = Bun.spawnSync(process.platform === "win32" ? ["C:\\Windows\\System32\\cmd.exe", "/d", "/c", "exit", "0"] : ["/bin/cat", own]);
          if (child.exitCode !== 0) throw new Error(`child ends with ${child.exitCode}`);
        }),
        childReadsOther: await attempt(() => {
          const child = Bun.spawnSync(process.platform === "win32" ? ["C:\\Windows\\System32\\cmd.exe", "/d", "/c", "type", tries.other] : ["/bin/cat", tries.other]);
          if (child.exitCode !== 0) throw new Error(`child ends with ${child.exitCode}`);
        }),
        declared: await connects(tries.declared),
        undeclaredSamePort: await connects(tries.undeclared),
        otherPort: await connects(tries.otherPort),
        outside: await connects(tries.outside),
      };
      writeFileSync(path.join(host.directory, "found.json"), JSON.stringify(found));
      return { events: Stream.never, operations: {} };
    }),
});
