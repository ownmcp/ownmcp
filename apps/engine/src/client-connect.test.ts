import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { Effect, Layer, Result, Schema } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { configuratorIn, definition, destinationIn, prepareDirectory, type Root, rootIn } from "../test/configurator-fixture.ts";
import { noEdit } from "../test/grants.ts";
import { onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { layerActionsFor } from "./actions.ts";
import { ClientConfigurator, type Configurator } from "./clients/configurator.ts";
import { layerDeviceActivity } from "./device-activity.ts";
import { closedGrant, freshGrant, layerProfiles, owner, stdio } from "./profiles.ts";

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

const store = () => path.join(scratch("client-connect"), "profiles.json");

const answered = <A, E>(file: string, configurator: Configurator, program: (client: Client) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(connected, program)).pipe(
    Effect.provide(layerActionsFor(owner).pipe(Layer.provideMerge(Layer.mergeAll(layerProfiles(file).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform, layerDeviceActivity(`${file}.activity`))))),
    Effect.provideService(ClientConfigurator, Effect.succeed(configurator)),
  );

const served = async <A, E>(file: string, program: (client: Client) => Effect.Effect<A, E>) => {
  const launched: [string, string][] = [];
  const configurator: Configurator = {
    profileIn: () => Effect.succeed(undefined),
    connect: ({ client, profile, ready = Effect.void }) => Effect.as(ready, (launched.push([client.id, profile]), { state: "already_configured" as const, destination: "" })),
    undo: () => Effect.succeed({ state: "already_absent", destination: "" }),
    reconcile: Effect.void,
  };
  return { answer: await Effect.runPromise(answered(file, configurator, program)), launched };
};

const onDevice = <A, E>(where: Root, program: (client: Client) => Effect.Effect<A, E>, profiles = path.join(where.data, "profiles.json")) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where), (configurator) => answered(profiles, configurator, program))));

const listed = (client: Client) => Effect.map(client["client list"]({}), ({ profiles }) => profiles.map(({ id, desktopControl }) => [id, desktopControl]));

const grantOf = (client: Client, profile: string) => client["client access"]({ principal: stdio(profile) });

describe("client connect", () => {
  test("gives each assistant a profile of its own, and the programs that read one file share theirs", async () => {
    const { answer, launched } = await served(store(), (client) =>
      Effect.andThen(
        Effect.forEach(["claude-code", "codex-cli", "codex-desktop"] as const, (id) => client["client connect"]({ client: id })),
        listed(client),
      ),
    );
    expect({ answer, launched }).toEqual({
      answer: [
        ["default", true],
        ["claude-code", true],
        ["codex-cli", true],
      ],
      launched: [
        ["claude-code", "claude-code"],
        ["codex-cli", "codex-cli"],
        ["codex-desktop", "codex-cli"],
      ],
    });
  });

  test("starts a new profile with Read and write for all accounts, and makes the profile that the caller names", async () => {
    const { answer, launched } = await served(store(), (client) => Effect.andThen(client["client connect"]({ client: "claude-code", profile: "work" }), grantOf(client, "work")));
    expect({ grant: answer.grant, launched }).toEqual({ grant: freshGrant(stdio("work")), launched: [["claude-code", "work"]] });
  });

  test("keeps the rights of a profile on a second connect and on an undo, and a change of one profile leaves the others", async () => {
    const file = store();
    const closed = closedGrant(stdio("claude-code"));
    const { answer } = await served(file, (client) =>
      Effect.gen(function* () {
        yield* client["client connect"]({ client: "claude-code" });
        yield* client["client connect"]({ client: "codex-cli" });
        const { revision } = yield* grantOf(client, "claude-code");
        yield* client["client grant"]({ grant: closed, expectedRevision: revision, edit: noEdit });
        yield* client["client group"]({ id: "claude-code", desktopControl: false });
        yield* client["client undo"]({ client: "claude-code" });
        yield* client["client connect"]({ client: "claude-code" });
        return { profiles: yield* listed(client), claude: (yield* grantOf(client, "claude-code")).grant, codex: (yield* grantOf(client, "codex-cli")).grant };
      }),
    );
    expect(answer).toEqual({
      profiles: [
        ["default", true],
        ["claude-code", false],
        ["codex-cli", true],
      ],
      claude: closed,
      codex: freshGrant(stdio("codex-cli")),
    });
    expect((await served(file, listed)).answer).toEqual(answer.profiles);
  });

  test("keeps the profile of a connected assistant when the next connect names none, also from another program that reads the file", async () => {
    const where = rootIn("client-connect-again");
    prepareDirectory(where, definition("codex-cli"));
    const entry = destinationIn(where, definition("codex-cli"));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        const first = yield* client["client connect"]({ client: "codex-cli", profile: "work" });
        const written = fs.readFileSync(entry, "utf8");
        yield* client["client group"]({ id: "work", desktopControl: false });
        const again = yield* Effect.forEach(["codex-cli", "codex-desktop"] as const, (id) => client["client connect"]({ client: id }));
        return { states: [first, ...again].map(({ state }) => state), profiles: yield* listed(client), kept: fs.readFileSync(entry, "utf8") === written };
      }),
    );
    expect(seen).toEqual({
      states: ["applied", "already_registered", "already_registered"],
      profiles: [
        ["default", true],
        ["work", false],
      ],
      kept: true,
    });
  });

  const refused = async (where: Root, id: "codex-cli" | "grok-build", store?: string) => {
    const seen = await onDevice(where, (client) => Effect.all({ outcome: Effect.result(client["client connect"]({ client: id })), profiles: listed(client) }), store);
    return { failed: Result.isFailure(seen.outcome) && seen.outcome.failure._tag, profiles: seen.profiles };
  };

  test("adds no profile when another entry has the name", async () => {
    const where = rootIn("client-connect-foreign");
    prepareDirectory(where, definition("grok-build"));
    fs.writeFileSync(destinationIn(where, definition("grok-build")), JSON.stringify({ mcpServers: { ownmcp: { command: "/usr/bin/other", args: ["serve"] } } }));
    expect(await refused(where, "grok-build")).toEqual({ failed: "NameInUse", profiles: [["default", true]] });
  });

  test.skipIf(process.platform === "win32")("adds no profile when the folder of the program refuses the file", async () => {
    const where = rootIn("client-connect-closed");
    const folder = prepareDirectory(where, definition("codex-cli"));
    fs.chmodSync(folder, 0o500);
    try {
      expect(await refused(where, "codex-cli")).toEqual({ failed: "ReadOnly", profiles: [["default", true]] });
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  const contents = (folder: string) =>
    Object.fromEntries(
      fs
        .readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .map((file) => [path.relative(folder, file), fs.readFileSync(file, "utf8")]),
    );

  const noWrite = () => spyOn(fs, "fsyncSync").mockImplementation(() => {
    throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
  });

  const heldFile = () => spyOn(promises, "rename").mockRejectedValue(Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }));

  test.each<[string, () => { readonly mockRestore: () => void }, (client: Client) => Effect.Effect<unknown, { readonly _tag: string }>]>([
    ["a connect whose entry cannot be written", noWrite, (client) => client["client connect"]({ client: "codex-cli" })],
    ["a connect whose profile cannot be saved", heldFile, (client) => client["client connect"]({ client: "codex-cli" })],
    ["a connect by hand whose profile cannot be saved", heldFile, (client) => client["client connect"]({ client: "grok-build" })],
    ["a change of the switch", heldFile, (client) => client["client group"]({ id: "default", desktopControl: false })],
    ["a change of the rights", heldFile, (client) => Effect.flatMap(grantOf(client, "default"), ({ revision }) => client["client grant"]({ grant: closedGrant(stdio("default")), expectedRevision: revision, edit: noEdit }))],
  ])("answers NotSaved and leaves every file and right as it was after %s", async (_, block, change) => {
    const where = rootIn("client-connect-unsaved");
    const saved = path.join(where.data, "saved");
    fs.mkdirSync(saved, { mode: 0o700 });
    for (const id of ["codex-cli", "grok-build"] as const) prepareDirectory(where, definition(id));
    fs.writeFileSync(destinationIn(where, definition("grok-build")), '{ "mcpServers": {} }\n');
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          yield* client["client group"]({ id: "default", desktopControl: true });
          const state = Effect.gen(function* () {
            const own = Object.entries(contents(saved)).filter(([name]) => !name.includes(".activity"));
            return { programs: contents(path.join(where.root, "home")), own, profiles: yield* listed(client), grant: yield* grantOf(client, "default") };
          });
          const before = yield* state;
          const blocked = yield* Effect.sync(block);
          const outcome = yield* Effect.ensuring(Effect.result(change(client)), Effect.sync(() => blocked.mockRestore()));
          return { failed: Result.isFailure(outcome) && outcome.failure._tag, before, after: yield* state };
        }),
      path.join(saved, "profiles.json"),
    );
    expect(seen.before.own.map(([name]) => name)).toEqual(["profiles.json"]);
    expect({ failed: seen.failed, after: seen.after }).toEqual({ failed: "NotSaved", after: seen.before });
  });

  test("answers StorageFull and leaves the folder of the program as it was when the profile finds no room, and works once there is room", () =>
    onDisk("full-connect-profile", async (disk) => {
      const where = rootIn("client-connect-full");
      const folder = prepareDirectory(where, definition("codex-cli"));
      const connect = async () => ({ ...(await refused(where, "codex-cli", path.join(disk.root, "profiles.json"))), files: fs.readdirSync(folder) });
      disk.fill("saves");
      const full = await connect();
      disk.free();
      expect({ full, room: await connect() }).toEqual({
        full: { failed: "StorageFull", profiles: [["default", true]], files: [] },
        room: {
          failed: false,
          profiles: [
            ["default", true],
            ["codex-cli", true],
          ],
          files: ["config.toml"],
        },
      });
    }));

  const connectedByHand = async (where: Root) => {
    const file = destinationIn(where, definition("claude-code"));
    fs.writeFileSync(file, "{}");
    const { step } = Schema.decodeUnknownSync(Schema.Struct({ step: Schema.Struct({ entry: Schema.String }) }))(await onDevice(where, (client) => client["client connect"]({ client: "claude-code" })));
    const { ownmcp } = JSON.parse(step.entry).mcpServers;
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: { ...ownmcp, env: {} } } }));
    return file;
  };

  test("gives a profile that only the file of the program names no access, says so, and leaves the restricted one as it was", async () => {
    const where = rootIn("client-connect-stray");
    const file = await connectedByHand(where);
    const readOnly = { ...freshGrant(stdio("claude-code")), selection: { kind: "allAccounts" as const, defaultLevel: "read" as const } };
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        const { revision } = yield* grantOf(client, "claude-code");
        yield* client["client grant"]({ grant: readOnly, expectedRevision: revision, edit: noEdit });
        yield* Effect.sync(() => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"--client-profile","claude-code"', '"--client-profile","stray"')));
        const again = yield* client["client connect"]({ client: "claude-code" });
        return { again, profiles: yield* listed(client), stray: (yield* grantOf(client, "stray")).grant, claude: (yield* grantOf(client, "claude-code")).grant };
      }),
    );
    expect(seen).toEqual({
      again: { state: "already_configured", destination: file, withoutAccess: "stray" },
      profiles: [
        ["default", true],
        ["claude-code", true],
        ["stray", false],
      ],
      stray: closedGrant(stdio("stray")),
      claude: readOnly,
    });
  });

  test("starts the program's own profile open when its entry is older than the stored profiles", async () => {
    const where = rootIn("client-connect-fresh-store");
    const file = await connectedByHand(where);
    fs.rmSync(path.join(where.data, "profiles.json"));
    const seen = await onDevice(where, (client) => Effect.all({ again: client["client connect"]({ client: "claude-code" }), claude: grantOf(client, "claude-code") }));
    expect({ again: seen.again, claude: seen.claude.grant }).toEqual({ again: { state: "already_configured", destination: file }, claude: freshGrant(stdio("claude-code")) });
  });

  test("brings the profile of a connected Claude Code back, without access, once the stored profiles were unreadable", async () => {
    const where = rootIn("client-connect-lost");
    await connectedByHand(where);
    fs.writeFileSync(path.join(where.data, "profiles.json"), "{");
    const seen = await onDevice(where, (client) => Effect.all({ again: client["client connect"]({ client: "claude-code" }), profiles: listed(client) }));
    expect({ state: seen.again.state, profiles: seen.profiles }).toEqual({
      state: "already_configured",
      profiles: [
        ["default", false],
        ["claude-code", false],
      ],
    });
  });

  test("starts every new profile without access once the stored profiles were unreadable, also after a restart", async () => {
    const file = store();
    fs.writeFileSync(file, "{");
    await served(file, (client) => client["client connect"]({ client: "claude-code" }));
    const { answer } = await served(file, (client) => Effect.andThen(client["client connect"]({ client: "codex-cli" }), Effect.all({ profiles: listed(client), claude: grantOf(client, "claude-code"), codex: grantOf(client, "codex-cli") })));
    expect({ profiles: answer.profiles, claude: answer.claude.grant, codex: answer.codex.grant }).toEqual({
      profiles: [
        ["default", false],
        ["claude-code", false],
        ["codex-cli", false],
      ],
      claude: closedGrant(stdio("claude-code")),
      codex: closedGrant(stdio("codex-cli")),
    });
  });
});
