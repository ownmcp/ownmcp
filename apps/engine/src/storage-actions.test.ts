import { afterEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { StorageShown } from "@ownmcp/contracts/storage";
import { makeHandles, mirrorAcquire } from "@ownmcp/mirror/lifetime";
import { Effect, Layer, Result, Schema } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { servicesAt } from "../test/mirror-start.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import type { AdmissionServices } from "./admission.ts";
import { Mirror, type MirrorState, mirrorLayout, openFence, storageAt } from "./daemon.ts";
import { actingAs, type Caller, owner, Principal } from "./profiles.ts";

const child = path.join(import.meta.dir, "..", "test", "mirror-start-child.ts");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const installation = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-storage-actions-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const prepared = async (root: string, ...args: ReadonlyArray<string>) => {
  const spawned = Bun.spawn([process.execPath, child, root, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
  return { code, stdout, stderr };
};

const withCopy = async (...accounts: ReadonlyArray<string>) => {
  const root = await installation();
  expect((await prepared(root, "seed")).code).toBe(0);
  for (const account of accounts) expect((await prepared(root, "copy", account, "copy")).stdout).toContain("killed-after-copy");
  return root;
};

const startedAt = (root: string) =>
  Effect.gen(function* () {
    const fence = yield* openFence(root, "retained");
    const rows = yield* fence.lifetimes;
    const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: mirrorAcquire(mirrorLayout(root).fileOf) });
    const storage = yield* storageAt(handles, fence, root);
    return { _tag: "Started", handles, storage, accounts: rows.map((row) => row.account), refused: [] } satisfies MirrorState;
  });

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

const mcp = (name: string, input: Schema.Json, caller: Caller = actingAs("default")) =>
  Effect.flatMap(actionTools, (tools) => {
    const tool = tools.find((held) => held.definition.name === name);
    if (tool === undefined) return Effect.die(new Error(`No MCP tool is named ${name}.`));
    return Effect.result(tool.run(input).pipe(Effect.provideService(Principal, caller)));
  });

const served = <A, E>(root: string, program: (client: Client) => Effect.Effect<A, E, AdmissionServices>, caller: Caller = owner) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mirror = yield* startedAt(root);
        return yield* Effect.scoped(Effect.flatMap(connected, program)).pipe(Effect.provide(Layer.mergeAll(layerActionsFor(caller).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform)), Effect.provideService(Mirror, mirror));
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

const leaves = (value: unknown): ReadonlyArray<string | number> => {
  if (typeof value === "string" || typeof value === "number") return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, inner]) => [key, ...leaves(inner)]);
  return [];
};

const selectionId = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/u;

describe("storage show", () => {
  test("lists the destination with its categories and the migration copy under an opaque selection id, on the command line and in desktop control, with no account name, generation, host path or device id", async () => {
    const root = await withCopy("a");
    const seen = await served(root, (client) =>
      Effect.gen(function* () {
        const command = yield* client["storage show"]({});
        const tool = yield* mcp("ownmcp_storage_show", {});
        return { command, tool: Result.isSuccess(tool) ? tool.success : tool.failure };
      }),
    );
    const [destination] = seen.command.destinations;
    const device = String(statSync(root).dev);
    const leaked = leaves([seen.command, seen.tool]).filter((leaf) => typeof leaf === "string" && (["a", "b", "g1", "account", "file", "generation", device].includes(leaf) || leaf.includes(root) || leaf.includes("mirror.db")));
    const tool = Schema.decodeUnknownSync(StorageShown)(seen.tool);
    expect({
      tool: { destinations: tool.destinations.map(({ id }) => id), selections: tool.selections },
      destinations: seen.command.destinations.length,
      categories: destination?.categories.flatMap(({ category, files }) => (category === "database" || category === "migrationCopy" ? [[category, files > 0]] : [])).toSorted(),
      databases: destination?.categories.find(({ category }) => category === "database")?.files,
      selections: seen.command.selections.map(({ id, destination: at }) => [selectionId.test(id), at === destination?.id]),
      leaked,
    }).toEqual({
      tool: { destinations: seen.command.destinations.map(({ id }) => id), selections: seen.command.selections },
      destinations: 1,
      categories: [["database", true], ["migrationCopy", true]],
      databases: 2,
      selections: [[true, true]],
      leaked: [],
    });
  });
});
