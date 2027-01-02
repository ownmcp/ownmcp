import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { type LocalClient, localClients, type Signal, signalText, type System } from "@ownmcp.dev/actions/clients";
import { checkedSignals } from "@ownmcp.dev/actions/signals";
import { Effect, FileSystem, Layer, Result } from "effect";
import { connected } from "../../test/actions-client.ts";
import { layerNoPlatform } from "../../test/admission-seams.ts";
import { scratch } from "../../test/harness.ts";
import { driveAt } from "../../test/silent-drive.ts";
import { actionTools, layerActionsFor } from "../actions.ts";
import { type ActionCaller, actingAs, layerProfiles, owner } from "../profiles.ts";
import { system } from "../system.ts";
import { type Checks, detect } from "./detect.ts";
import { destinationOf, resolve, type Surroundings, surroundingsOf } from "./places.ts";
import { Reached } from "./reach.ts";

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

const checksOf = (on: System, client: LocalClient, count = client.systems[on].signals.length): Checks => {
  const signals: ReadonlyArray<Signal> = client.systems[on].signals;
  return signals.slice(0, count).map((signal) => ({ client: client.id, system: on, signal: signalText(on, signal) }));
};

const everyCheck = localClients.flatMap((client) => checksOf(system, client));

const absentStatus = (client: LocalClient) => (signalsHere(client).length === 0 || signalsHere(client).some(({ kind }) => kind === "loginPath") ? "unknown" : "not found");

const detected = (definitions: ReadonlyArray<LocalClient>, surroundings: Surroundings, checked: Checks = everyCheck, layer: Layer.Layer<FileSystem.FileSystem> = BunFileSystem.layer) =>
  Effect.runPromise(detect(definitions, system, surroundings, checked).pipe(Effect.provide(layer)));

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
  test.skipIf(system === "win32")("looks below an absolute HOME and in absolute PATH directories only, and answers unknown for relative ones that reach the same file", async () => {
    const home = fs.mkdtempSync(path.join(tmpdir(), "ownmcp-detect-home-"));
    try {
      const bin = path.join(home, ".local", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "claude"), "", { mode: 0o755 });
      const relative = path.relative(process.cwd(), bin);
      const clients = localClients.filter(({ id }) => id === "claude-code");
      const check = (env: { readonly HOME?: string; readonly PATH?: string }) => {
        const surroundings = surroundingsOf(system, env);
        return detected(clients, { ...surroundings, roots: { ...surroundings.roots, root: path.join(home, "root") } });
      };
      expect(await Promise.all([check({ HOME: home }), check({ HOME: path.relative(process.cwd(), home) }), check({ PATH: bin }), check({ PATH: relative })])).toEqual([
        [{ client: "claude-code", status: "found", signal: "executable" }],
        [{ client: "claude-code", status: "unknown" }],
        [{ client: "claude-code", status: "found", signal: "loginPath" }],
        [{ client: "claude-code", status: "unknown" }],
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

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

  test.skipIf(system === "win32")("answers unknown for a program on a folder that does not answer, and still finds the others", async () => {
    const surroundings = fixture("detect-silent");
    for (const signal of localClients.flatMap(signalsHere)) if (signal.kind === "loginPath" && signal.name !== "claude") install(surroundings, signal);
    const drive = driveAt(path.join(surroundings.roots.home ?? "", ".local"));
    await Effect.runPromise(drive.stop);
    const claude = localClients.filter(({ id }) => id === "claude-code").map((client): LocalClient => ({ ...client, systems: { ...client.systems, [system]: { ...client.systems[system], signals: signalsHere(client).filter(({ kind }) => kind === "executable") } } }));
    const codex = localClients.filter(({ id }) => id === "codex-cli");
    const calls: string[] = [];
    const through = (clients: ReadonlyArray<LocalClient>) => Effect.runPromise(detect(clients, system, surroundings, everyCheck).pipe(Effect.provideService(Reached, drive.reach()), Effect.provide(spied(calls))));
    const silent = await Promise.all([through(claude), through(codex)]);
    await Effect.runPromise(drive.answer);
    expect(await through(claude)).toEqual([{ client: "claude-code", status: "not found" }]);
    expect(silent).toEqual([[{ client: "claude-code", status: "unknown" }], [{ client: "codex-cli", status: "found", signal: "loginPath" }]]);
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
    expect(seen).toEqual([settings, swapped, ...others].map(() => localClients.map((client) => ({ client: client.id, status: absentStatus(client) }))));
  });

  test("calls stat on the file system and nothing else, so it opens and reads no file", async () => {
    const surroundings = fixture("detect-spied");
    for (const signal of localClients.flatMap(signalsHere)) install(surroundings, signal);
    const calls: string[] = [];
    const seen = await detected(localClients, surroundings, everyCheck, spied(calls));
    expect({ methods: [...new Set(calls)], statuses: seen.map(({ status }) => status) }).toEqual({
      methods: ["stat"],
      statuses: localClients.map((client) => (signalsHere(client).length === 0 ? "unknown" : "found")),
    });
  });

  test("answers not found only when every signal of the program is checked and absent, and unknown while one is unchecked, even with its file present", async () => {
    const [shipped] = localClients.filter(({ id }) => id === "claude-code");
    if (shipped === undefined) throw new Error("The definitions hold no Claude Code.");
    const client: LocalClient = { ...shipped, systems: { ...shipped.systems, [system]: { ...shipped.systems[system], signals: signalsHere(shipped).slice(0, 2) } } };
    const [, second] = signalsHere(client);
    if (second === undefined) throw new Error("Claude Code has one signal on this system.");
    const empty = fixture("detect-empty");
    const holding = fixture("detect-unchecked");
    install(holding, second);
    const statusOf = async (count: number, surroundings: Surroundings) => (await detected([client], surroundings, checksOf(system, client, count))).map(({ status }) => status);
    expect(await Promise.all([statusOf(0, empty), statusOf(1, empty), statusOf(1, holding), statusOf(2, empty), statusOf(2, holding)])).toEqual([["unknown"], ["unknown"], ["unknown"], ["not found"], ["found"]]);
  });

  describe.skipIf(system === "win32")("a program outside the PATH of the engine", () => {
    test.each(["darwin", "linux"] as const)("reads unknown on %s in an nvm folder, also with every documented place checked and empty, and found at its first documented place", async (on) => {
      const programs = { "claude-code": "claude", "codex-cli": "codex", "grok-terminal": "grok" };
      const definitions = localClients.filter(({ id }) => id in programs);
      const checks = definitions.flatMap((client) => checksOf(on, client));
      const elsewhere = fixture(`detect-elsewhere-${on}`);
      for (const name of Object.values(programs)) install(elsewhere, { kind: "executable", at: ["home", ".nvm", "versions", "node", "v26.13.0", "bin", name] });
      const documented = fixture(`detect-documented-${on}`);
      for (const { systems } of definitions) for (const signal of systems[on].signals.slice(0, 1)) install(documented, signal);
      const statuses = async (surroundings: Surroundings) => (await Effect.runPromise(detect(definitions, on, surroundings, checks).pipe(Effect.provide(BunFileSystem.layer)))).map(({ status }) => status);
      expect({ elsewhere: await statuses(elsewhere), documented: await statuses(documented) }).toEqual({ elsewhere: ["unknown", "unknown", "unknown"], documented: ["found", "found", "found"] });
    });
  });

  test("finds every program with the shipped checks, except the ChatGPT desktop app on Linux and Windows", async () => {
    const surroundings = fixture("detect-shipped");
    for (const signal of localClients.flatMap(signalsHere)) install(surroundings, signal);
    const seen = await detected(localClients, surroundings, checkedSignals);
    expect(seen.map(({ client, status }) => [client, status])).toEqual(localClients.map(({ id }) => [id, id === "codex-desktop" && system !== "darwin" ? "unknown" : "found"]));
  });
});

const detectAs = (principal: ActionCaller) => {
  const file = path.join(scratch("detect-profiles"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(connected, (client) => Effect.result(client["client detect"]({})))).pipe(
      Effect.provide(Layer.mergeAll(layerActionsFor(principal), layerProfiles(file)).pipe(Layer.provide(layerNoPlatform))),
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
