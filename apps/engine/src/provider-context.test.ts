import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect } from "effect";
import { actionOver, enrolled, enrolmentOf, fixtureSite, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../test/platform-engine.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a provider finds no service of the engine in its context", async () => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-context-"));
  roots.push(root);
  const site = fixtureSite();
  const seen: Array<{ readonly call: string; readonly keys: ReadonlyArray<string> }> = [];
  const looking = (call: string) => Effect.map(Effect.context<never>(), (context) => void seen.push({ call, keys: [...context.mapUnsafe.keys()].toSorted() }));
  const executor: Executor = {
    ...site.executor,
    read: (request) => Effect.andThen(looking("read"), site.executor.read(request)),
    write: (request) => Effect.andThen(looking("write"), site.executor.write(request)),
  };
  const target = testEndpoint(root);
  await seedAccounts(root);
  const { lease } = scriptedLease(() => Effect.succeed(executor));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
  await daemon.announced;
  await actionOver(target, "tool call", { tool: "whoami", account: "a", input: {} });
  await actionOver(target, "tool call", { tool: "send_message", account: "a", input: { conversation: "c-1", text: "hello" }, intentId: "one" });
  await daemon.stop();
  expect(new Set(seen.map(({ call }) => call))).toEqual(new Set(["read", "write"]));
  expect([...new Set(seen.flatMap(({ keys }) => keys))].toSorted()).toEqual([
    "effect/Logger/CurrentLoggers",
    "effect/Scope",
    "effect/crypto/Digest",
    "ownmcp/actions/Wanted",
    "ownmcp/core/Admitted",
    "ownmcp/core/SessionExecutor",
    "ownmcp/engine/CallConnection",
    "ownmcp/engine/CallRecipe",
    "ownmcp/engine/ConnectionLimit",
  ]);
}, 60_000);

test.each(["a read", "the lease"] as const)("20 errors of %s in one call give 10 lines and the notice", async (place) => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-context-"));
  roots.push(root);
  const site = fixtureSite();
  const noisy = Effect.forEach(Array.from({ length: 20 }), (_, at) => Effect.logError(`noisy ${at}`), { discard: true });
  const executor: Executor = place === "a read" ? { ...site.executor, read: (request) => Effect.andThen(noisy, site.executor.read(request)) } : site.executor;
  const target = testEndpoint(root);
  await seedAccounts(root);
  const { lease } = scriptedLease(() => Effect.as(place === "the lease" ? noisy : Effect.void, executor));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
  await daemon.announced;
  await actionOver(target, "tool call", { tool: "whoami", account: "a", input: {} });
  await daemon.stop();
  const told = daemon.logs.flatMap((line) => /noisy|Left out.*connection\./u.exec(line)?.[0] ?? []);
  expect(told).toEqual([...Array.from({ length: 10 }, () => "noisy"), "Left out 10 more warnings and errors of this connection."]);
}, 60_000);
