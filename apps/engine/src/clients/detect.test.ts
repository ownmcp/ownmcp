import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { type LocalClient, localClients, type Signal } from "@ownmcp/actions/clients";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { Effect, FileSystem, Layer, Result } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../../test/admission-seams.ts";
import { scratch } from "../../test/harness.ts";
import { actionTools, layerActionsFor } from "../actions.ts";
import { actingAs, type Caller, layerProfiles, owner } from "../profiles.ts";
import { system } from "../system.ts";
import { detect, detectQualified } from "./detect.ts";
import { destinationOf, resolve, type Surroundings } from "./places.ts";

const fixture = (label: string): Surroundings => {
  const root = scratch(label);
  const under = (name: string) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };
  return {
    roots: system === "win32" ? { home: under("home"), localAppData: under("local"), appData: under("roaming"), programFiles: under("program files") } : { home: under("home"), root: under("root") },
    loginPath: [under("bin one"), under("bin two")],
    variables: {},
  };
};

const placeOf = (surroundings: Surroundings, signal: Signal) => {
  const place = signal.kind === "loginPath" ? path.join(surroundings.loginPath[1] ?? "", signal.name) : resolve(system, surroundings, signal.at);
  if (place === undefined) throw new Error(`The fixture resolves no place for ${JSON.stringify(signal)}.`);
  fs.mkdirSync(path.dirname(place), { recursive: true });
  return place;
};

const install = (surroundings: Surroundings, signal: Signal) => {
  const place = placeOf(surroundings, signal);
  if (signal.kind === "bundle" || signal.kind === "package") return void fs.mkdirSync(place);
  fs.writeFileSync(place, "");
  fs.chmodSync(place, 0o755);
};

const signalsHere = (client: LocalClient): ReadonlyArray<Signal> => client.systems[system].signals;

const detected = (definitions: ReadonlyArray<LocalClient>, surroundings: Surroundings, layer: Layer.Layer<FileSystem.FileSystem> = BunFileSystem.layer) =>
  Effect.runPromise(detect(definitions, system, surroundings).pipe(Effect.provide(layer)));

const spied = (calls: string[]) =>
  Layer.effect(FileSystem.FileSystem)(
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      return new Proxy(real, {
        get: (target, key, receiver) => {
          const value: unknown = Reflect.get(target, key, receiver);
          return typeof value === "function"
            ? (...args: unknown[]) => {
                calls.push(String(key));
                return Reflect.apply(value, target, args);
              }
            : value;
        },
      });
    }),
  ).pipe(Layer.provide(BunFileSystem.layer));

describe("client detect on this system", () => {
  test("finds each installation signal of each program alone in a fresh root, with its kind", async () => {
    const cases = localClients.flatMap((client) => signalsHere(client).map((signal) => ({ client, signal })));
    const seen = await Promise.all(
      cases.map(({ client, signal }) => {
        const surroundings = fixture("detect-signal");
        install(surroundings, signal);
        return detected([client], surroundings);
      }),
    );
    expect(seen).toEqual(cases.map(({ client, signal }) => [{ client: client.id, status: "found", signal: signal.kind }]));
  });

  test("returns not found for settings alone, a directory at an executable place, a file at a bundle place, a file without execute permission and a dangling link", async () => {
    const settings = fixture("detect-settings");
    for (const client of localClients) {
      const destination = destinationOf(client, system, settings);
      if (destination === undefined) throw new Error(`The fixture resolves no destination for ${client.id}.`);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, "{}");
    }
    const swapped = fixture("detect-swapped");
    for (const signal of localClients.flatMap(signalsHere)) {
      const place = placeOf(swapped, signal);
      if (signal.kind === "bundle" || signal.kind === "package") fs.writeFileSync(place, "");
      else fs.mkdirSync(place, { recursive: true });
    }
    const posixOnly = system === "win32" ? [] : ["unexecutable", "dangling"];
    const others = posixOnly.map((label) => {
      const surroundings = fixture(`detect-${label}`);
      for (const signal of localClients.flatMap(signalsHere).filter(({ kind }) => kind === "executable" || kind === "loginPath")) {
        const place = placeOf(surroundings, signal);
        if (label === "dangling") fs.symlinkSync(path.join(path.dirname(place), "removed"), place);
        else fs.writeFileSync(place, "", { mode: 0o644 });
      }
      return surroundings;
    });
    const seen = await Promise.all([settings, swapped, ...others].map((surroundings) => detected(localClients, surroundings)));
    expect(seen).toEqual([settings, swapped, ...others].map(() => localClients.map(({ id }) => ({ client: id, status: "not found" }))));
  });

  test("calls stat on the file system and nothing else, so it opens and reads no file", async () => {
    const surroundings = fixture("detect-spied");
    for (const signal of localClients.flatMap(signalsHere)) install(surroundings, signal);
    const calls: string[] = [];
    const seen = await detected(localClients, surroundings, spied(calls));
    expect({ methods: [...new Set(calls)], statuses: seen.map(({ status }) => status) }).toEqual({
      methods: ["stat"],
      statuses: localClients.map((client) => (signalsHere(client).length === 0 ? "not found" : "found")),
    });
  });

  test("uses only the signals with a passing P3.8 result, which exist on Linux alone", async () => {
    const surroundings = fixture("detect-qualified");
    for (const signal of localClients.flatMap(signalsHere)) install(surroundings, signal);
    const { clients } = await Effect.runPromise(detectQualified(system, surroundings).pipe(Effect.provide(BunFileSystem.layer)));
    const found = system === "linux" ? { "claude-desktop": "executable", "claude-code": "executable", "grok-build": "executable" } : {};
    expect(Object.fromEntries(clients.flatMap((entry): ReadonlyArray<readonly [string, string]> => (entry.status === "found" ? [[entry.client, entry.signal]] : [])))).toEqual(found);
  });
});

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

const detectAs = (principal: Caller) => {
  const file = path.join(scratch("detect-profiles"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(connected, (client) => Effect.result(client["client detect"]({})))).pipe(
      Effect.provide(Layer.mergeAll(layerActionsFor(principal).pipe(Layer.provide(layerNoPlatform)), layerProfiles(file))),
    ),
  );
};

describe("client detect and its callers", () => {
  test("answers the owner with one row per local program, refuses a profile with GrantDenied, and is no MCP tool", async () => {
    const [mine, theirs] = await Promise.all([detectAs(owner), detectAs(actingAs("default"))]);
    const tools = await Effect.runPromise(Effect.provide(actionTools, layerNoPlatform));
    expect({
      owner: Result.match(mine, { onFailure: (error) => error._tag, onSuccess: ({ clients }) => clients.map(({ client }) => client) }),
      profile: Result.match(theirs, { onFailure: (error) => error._tag, onSuccess: () => "answered" }),
      listed: tools.map((tool) => tool.definition.name).filter((name) => name.startsWith("ownmcp_client_")),
    }).toEqual({
      owner: localClients.map(({ id }) => id),
      profile: "GrantDenied",
      listed: ["ownmcp_client_list"],
    });
  });
});
