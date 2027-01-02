import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import type { LocalClient } from "@ownmcp.dev/actions/clients";
import { isListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Deferred, Effect, Fiber, Layer, Option, Result, Schedule, Schema } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { claudeOn, configuratorIn, definition, destinationIn, installationOf, installExtension, installVendor, type Options, prepareDirectory, readOnlySettingsIn, type Root, rootIn, undoIn, vendorCalls } from "../test/configurator-fixture.ts";
import { noEdit } from "../test/grants.ts";
import { onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { driveAt } from "../test/silent-drive.ts";
import { windowsPlacesHere } from "../test/windows-places.ts";
import { layerActionsFor } from "./actions.ts";
import { bundleIn } from "./clients/bundle.ts";
import { ClientConfigurator, type Configurator, type Point } from "./clients/configurator.ts";
import { unsupportedBy } from "./clients/layer.ts";
import { layerDeviceActivity } from "./device-activity.ts";
import { type ActionCaller, actingAs, closedGrant, type Entries, freshGrant, layerProfiles, owner, Profiles, stdio } from "./profiles.ts";

const store = () => path.join(scratch("client-connect"), "profiles.json");

const answered = <A, E>(file: string, configurator: Configurator, program: (client: Client) => Effect.Effect<A, E>, caller: ActionCaller = owner) =>
  Effect.scoped(Effect.flatMap(connected, program)).pipe(
    Effect.provide(layerActionsFor(caller).pipe(Layer.provideMerge(Layer.mergeAll(layerProfiles(file).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform, layerDeviceActivity(`${file}.activity`))))),
    Effect.provideService(ClientConfigurator, Effect.succeed(configurator)),
  );

const served = async <A, E>(file: string, program: (client: Client) => Effect.Effect<A, E>, entries: Entries = {}, caller: ActionCaller = owner) => {
  const launched: [string, string][] = [];
  const configurator: Configurator = {
    profilesIn: ({ id }) => Effect.succeed({ named: entries[id] ?? [], unread: false }),
    formerProfilesIn: () => Effect.succeed({ named: [], unread: false }),
    registration: () => Effect.succeed({ state: "unknown" }),
    connect: ({ client, profile, ready = Effect.void }) => Effect.as(ready, (launched.push([client.id, profile]), { state: "already_configured" as const, destination: "" })),
    undo: () => Effect.succeed({ state: "already_absent", destination: "" }),
    reconcile: Effect.void,
  };
  return { answer: await Effect.runPromise(answered(file, configurator, program, caller)), launched };
};

const onDevice = <A, E>(where: Root, program: (client: Client) => Effect.Effect<A, E>, profiles = path.join(where.data, "profiles.json"), options: Options = {}) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, options), (configurator) => answered(profiles, configurator, program))));

const listed = (client: Client) => Effect.map(client["client list"]({}), ({ profiles }) => profiles.map(({ id, desktopControl }) => [id, desktopControl]));

const grantOf = (client: Client, profile: string) => client["client access"]({ principal: stdio(profile) });

const copies: ReadonlyArray<readonly [string, ReadonlyArray<string | undefined>, string | undefined]> = [
  ["the build that was seen", ["2.0.25"], "2.0.25"],
  ["an older build", ["2.0.9"], "2.0.9"],
  ["two copies that are too old", ["2.0.24", "2.0.25"], "2.0.24"],
  ["a newer build", ["2.0.26"], undefined],
  ["a newer copy beside an old one", ["2.0.25", "2.1.0"], undefined],
  ["a build that cannot be read", [undefined], undefined],
  ["an unread copy beside an old one", ["2.0.25", undefined], undefined],
  ["no copy", [], undefined],
];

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

  test.each(copies)("refuses Grok Build only where every copy is too old, and then adds no entry, no profile and no step: %s", async (_, builds, refused) => {
    const where = rootIn("unsupported");
    const answer = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const connect = yield* client["client connect"]({ client: "grok-terminal" });
          const { attempts } = yield* client["activity device"]({});
          return { connect, profiles: yield* listed(client), noted: attempts.filter(isListedAttempt).map(({ outcome }) => outcome) };
        }),
      undefined,
      { unsupported: unsupportedBy(() => Effect.succeed(builds.map((build) => Option.fromUndefinedOr(build)))) },
    );
    expect({ ...answer, connect: refused === undefined ? answer.connect.state : answer.connect }).toEqual(
      refused === undefined
        ? { connect: "client_managed", profiles: [["default", true], ["grok-terminal", true]], noted: [{ kind: "returned", state: "client_managed", reason: "missing_directory" }] }
        : { connect: { state: "not_supported", build: refused }, profiles: [["default", true]], noted: [{ kind: "returned", state: "not_supported" }] },
    );
  });

  test("still gives the entry of Grok Build for a version that is no valid SemVer", async () => {
    const connect = await onDevice(rootIn("odd-version"), (client) => client["client connect"]({ client: "grok-terminal" }), undefined, {
      unsupported: unsupportedBy(({ version }) => Effect.succeed([Option.fromUndefinedOr(version?.build.exec("grok 2.1.0_beta (abc)\n")?.[1])])),
    });
    expect(connect.state).toBe("client_managed");
  });

  test("reads the build from what the released Grok Build prints", () => {
    const { version }: LocalClient = definition("grok-terminal");
    expect(version?.build.exec("grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n")?.[1]).toBe("2.0.25");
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

  const endedIn = (client: Client) => Effect.map(client["client list"]({}), ({ profiles }) => profiles.filter(({ disconnected }) => disconnected === true).map(({ id }) => id));

  const connectsAs = (client: Client, id: "claude-code" | "codex-cli" | "codex-desktop" | "grok-build", profile?: string) => client["client connect"]({ client: id, ...(profile === undefined ? {} : { profile }) });

  test.each([
    ["the entry names a profile that nobody has", ["ghost"], ["claude-code", "work"]],
    ["the entry names no profile", [], ["claude-code", "work"]],
    ["the entry names a profile that no assistant got", ["default"], ["default", "claude-code", "work"]],
    ["one of two entries names a profile that no assistant got", ["work", "default"], ["default", "claude-code", "work"]],
  ])("an undo ends every profile the assistant got since its last undo when %s", async (_, inEntry, ended) => {
    const { answer } = await served(
      store(),
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, "claude-code");
          yield* connectsAs(client, "claude-code", "work");
          yield* connectsAs(client, "codex-cli");
          const { closedProfile } = yield* client["client undo"]({ client: "claude-code" });
          return { ended: yield* endedIn(client), closedProfile };
        }),
      { "claude-code": inEntry },
    );
    expect(answer).toEqual({ ended, closedProfile: ended.includes("default") ? "default" : undefined });
  });

  test("an undo changes nothing and names the other assistant on the profile, and ends both once the caller says so", async () => {
    const { answer } = await served(
      store(),
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, "claude-code");
          yield* connectsAs(client, "codex-cli");
          const refused = yield* Effect.flip(client["client undo"]({ client: "claude-code" }));
          const before = yield* endedIn(client);
          const { alsoDisconnected } = yield* client["client undo"]({ client: "claude-code", others: true });
          return { refused, before, alsoDisconnected, ended: yield* endedIn(client) };
        }),
      { "claude-code": ["codex-cli"] },
    );
    expect(answer).toEqual({
      refused: expect.objectContaining({ _tag: "InputInvalid", paths: ["/others"], alsoEnds: ["codex-cli"], details: [{ origin: "core", text: expect.stringContaining("Codex (codex-cli)") }] }),
      before: [],
      alsoDisconnected: ["codex-cli"],
      ended: ["claude-code", "codex-cli"],
    });
  });

  describe("an undo that ends other assistants too", () => {
    const shared = (label: string, ids: ReadonlyArray<"claude-code" | "codex-cli" | "grok-build">) => {
      const where = rootIn(label);
      for (const id of ids) prepareDirectory(where, definition(id));
      return { where, fileOf: (id: (typeof ids)[number]) => destinationIn(where, definition(id)) };
    };
    const textIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
    const onWork = (client: Client, ids: ReadonlyArray<"claude-code" | "codex-cli" | "grok-build">) => Effect.forEach(ids, (id) => connectsAs(client, id, "work"), { discard: true });

    test("takes its entry out of the settings of each of them", async () => {
      const ids = ["claude-code", "codex-cli", "grok-build"] as const;
      const { where, fileOf } = shared("shared-entries", ids);
      const seen = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ids);
          const before = ids.map((id) => textIn(fileOf(id))?.includes("ownmcp"));
          const answer = yield* client["client undo"]({ client: "claude-code", others: true });
          return { before, answer, after: ids.map((id) => textIn(fileOf(id))) };
        }),
      );
      expect(seen).toEqual({
        before: [true, true, true],
        answer: expect.objectContaining({
          state: "removed",
          alsoDisconnected: ["codex-cli", "grok-build"],
          otherEntries: [
            { client: "codex-cli", entry: "gone", destination: fileOf("codex-cli") },
            { client: "grok-build", entry: "gone", destination: fileOf("grok-build") },
          ],
        }),
        after: [null, null, null],
      });
    });

    const own = (where: Root, profile: string) => `[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(where.command)}\nargs = ["--client-profile", "${profile}", "--installation", "${installationOf(where)}"]\n`;

    test.each([
      ["has a setting of the person", (where: Root) => `${own(where, "work")}startup_timeout_sec = 30\n`, "left"],
      ["names a profile that stays open", (where: Root) => own(where, "private"), "changed"],
      ["starts another program", () => '[mcp_servers.ownmcp]\ncommand = "/usr/bin/theirs"\n', "changed"],
      ["nobody can read", () => "[mcp_servers.ownmcp\n", "unsure"],
    ] as const)("leaves an entry that %s byte for byte, names it, and still removes the entry of the next one", async (_, textFor, entry) => {
      const ids = ["claude-code", "codex-cli", "grok-build"] as const;
      const { where, fileOf } = shared("shared-kept", ids);
      const text = textFor(where);
      const seen = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ids);
          fs.writeFileSync(fileOf("codex-cli"), text);
          const { state, otherEntries = [], alsoDisconnected } = yield* client["client undo"]({ client: "claude-code", others: true });
          return { state, alsoDisconnected, entries: otherEntries.map((other) => [other.client, other.entry]), kept: textIn(fileOf("codex-cli")), next: textIn(fileOf("grok-build")) };
        }),
      );
      expect(seen).toEqual({ state: "removed", alsoDisconnected: ["codex-cli", "grok-build"], entries: [["codex-cli", entry], ["grok-build", "gone"]], kept: text, next: null });
    });

    test("leaves the entry of another installation, although the assistant could remove it", async () => {
      const { where, fileOf } = shared("shared-installation", ["claude-code", "codex-cli"]);
      const text = JSON.stringify({ mcpServers: { ownmcp: { type: "stdio", command: where.command, args: ["--client-profile", "work", "--installation", crypto.randomUUID()], env: {} } } });
      fs.writeFileSync(fileOf("claude-code"), text);
      installVendor(where, "claude-code");
      const seen = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ["codex-cli"]);
          const { otherEntries } = yield* client["client undo"]({ client: "codex-cli", others: true });
          return { otherEntries, kept: textIn(fileOf("claude-code")) };
        }),
      );
      expect(seen).toEqual({ otherEntries: [{ client: "claude-code", entry: "changed" }], kept: text });
    });

    test("still names the assistant of a profile of its own after the disconnect", async () => {
      const { where } = shared("shared-named", ["codex-cli"]);
      const named = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ["codex-cli"]);
          yield* client["client undo"]({ client: "codex-cli" });
          const { profiles } = yield* client["client list"]({});
          return profiles.flatMap(({ id, disconnected, programs }) => (id === "work" ? [{ disconnected, programs }] : []));
        }),
      );
      expect(named).toEqual([{ disconnected: true, programs: ["codex-cli"] }]);
    });

    test.each([
      ["no longer has an entry", "", []],
      ["still has its entry", "startup_timeout_sec = 30\n", ["codex-cli"]],
    ] as const)("counts an assistant that %s for the next connect of the profile", async (_, extra, returning) => {
      const { where, fileOf } = shared("shared-return", ["claude-code", "codex-cli"]);
      const seen = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ["claude-code", "codex-cli"]);
          if (extra !== "") fs.appendFileSync(fileOf("codex-cli"), extra);
          yield* client["client undo"]({ client: "claude-code", others: true });
          const again = yield* Effect.result(connectsAs(client, "claude-code", "work"));
          const { profiles } = yield* client["client list"]({});
          return { again: Result.isFailure(again) ? again.failure : again.success.state, programs: profiles.find(({ id }) => id === "work")?.programs };
        }),
      );
      expect(seen).toEqual(returning.length === 0 ? { again: "applied", programs: ["claude-code"] } : { again: expect.objectContaining({ profile: { id: "work", returning, unread: [] } }), programs: ["claude-code", "codex-cli"] });
    });

    test("ends the access of an assistant that got it back with its old entry, also when nobody can read its settings", async () => {
      const { where, fileOf } = shared("shared-unread-later", ["claude-code", "codex-cli"]);
      const seen = await onDevice(where, (client) =>
        Effect.gen(function* () {
          yield* onWork(client, ["claude-code", "codex-cli"]);
          fs.appendFileSync(fileOf("codex-cli"), "startup_timeout_sec = 30\n");
          yield* client["client undo"]({ client: "claude-code", others: true });
          yield* client["client connect"]({ client: "claude-code", profile: "work", others: true });
          const between = yield* endedIn(client);
          fs.writeFileSync(fileOf("codex-cli"), "[mcp_servers.ownmcp\n");
          yield* client["client undo"]({ client: "codex-cli", others: true });
          return { between, after: yield* endedIn(client) };
        }),
      );
      expect(seen).toEqual({ between: [], after: ["work"] });
    });

    const extended = (label: string) => {
      const where = rootIn(label);
      for (const id of ["claude-code", "claude-desktop"] as const) prepareDirectory(where, definition(id), claudeOn);
      const extensionOn = (profile: string) => installExtension(where, JSON.stringify({ server: { mcp_config: { command: where.command, args: ["--client-profile", profile, "--installation", installationOf(where)] } } }));
      return { where, extensionOn };
    };
    const inClaudeApp: Options = { on: claudeOn, qualifies: ({ id }) => Effect.succeed(id !== "claude-desktop") };

    test.each([
      ["work", "extension"],
      ["private", "changed"],
    ] as const)("names the extension of an assistant that starts the %s profile", async (profile, entry) => {
      const { where, extensionOn } = extended("shared-extension");
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            yield* connectsAs(client, "claude-code", "work");
            yield* client["client connect"]({ client: "claude-desktop", profile: "work" });
            extensionOn(profile);
            const { otherEntries = [] } = yield* client["client undo"]({ client: "claude-code", others: true });
            return otherEntries.map((other) => [other.client, other.entry]);
          }),
        undefined,
        inClaudeApp,
      );
      expect(seen).toEqual([["claude-desktop", entry]]);
    });

    const movedTo = (where: Root, variable: "CODEX_HOME" | "CLAUDE_CONFIG_DIR"): Root => {
      const folder = path.join(where.root, "moved settings");
      fs.mkdirSync(folder);
      return { ...where, surroundings: { ...where.surroundings, variables: { [variable]: folder } } };
    };

    test("finds the entry of an assistant whose settings have moved since the connect", async () => {
      const { where, fileOf } = shared("shared-moved", ["codex-cli", "grok-build"]);
      await onDevice(where, (client) => onWork(client, ["codex-cli", "grok-build"]));
      const later = movedTo(where, "CODEX_HOME");
      const file = destinationIn(later, definition("codex-cli"));
      fs.renameSync(fileOf("codex-cli"), file);
      const text = textIn(file);
      const seen = await onDevice(later, (client) =>
        Effect.gen(function* () {
          const { otherEntries } = yield* client["client undo"]({ client: "grok-build", others: true });
          return { otherEntries, alone: yield* client["client undo"]({ client: "codex-cli" }) };
        }),
      );
      expect({ ...seen, same: text !== null && textIn(file) === text }).toEqual({
        otherEntries: [{ client: "codex-cli", entry: "left", destination: file }],
        alone: expect.objectContaining({ state: "client_managed", destination: file, reason: "shared_file", step: expect.objectContaining({ kind: "remove", key: "mcp_servers.ownmcp" }) }),
        same: true,
      });
    });

    test("names the entry at the old and at the new place, and gives the command only for the new one", async () => {
      const { where, fileOf } = shared("shared-two-files", ["claude-code"]);
      await onDevice(where, (client) => onWork(client, ["claude-code"]));
      const old = fileOf("claude-code");
      const text = (textIn(old) ?? "").replace('"args"', '"timeout": 5, "args"');
      const later = movedTo(where, "CLAUDE_CONFIG_DIR");
      const file = destinationIn(later, definition("claude-code"));
      for (const each of [old, file]) fs.writeFileSync(each, text);
      const alone = await onDevice(where, (client) => client["client undo"]({ client: "claude-code" }));
      const answer = await onDevice(later, (client) => client["client undo"]({ client: "claude-code" }));
      const step = { kind: "remove", key: "mcpServers.ownmcp", after: expect.any(String) } as const;
      const command = ["claude", "mcp", "remove", "ownmcp", "--scope", "user"];
      expect({ alone, answer, kept: [old, file].map((each) => textIn(each) === text) }).toEqual({
        alone: { state: "client_managed", destination: old, reason: "shared_file", receipt: expect.any(String), step: { ...step, command } },
        answer: {
          state: "client_managed",
          destination: old,
          reason: "shared_file",
          receipt: expect.any(String),
          step,
          alsoThere: [{ destination: file, reason: "shared_file", step: { ...step, command } }],
        },
        kept: [true, true],
      });
    });

    test("names one place when the old and the new path are the same file", async () => {
      const { where, fileOf } = shared("shared-linked", ["codex-cli"]);
      await onDevice(where, (client) => onWork(client, ["codex-cli"]));
      const old = fileOf("codex-cli");
      fs.appendFileSync(old, "startup_timeout_sec = 20\n");
      const later = movedTo(where, "CODEX_HOME");
      const folder = path.dirname(destinationIn(later, definition("codex-cli")));
      fs.rmdirSync(folder);
      fs.renameSync(path.dirname(old), folder);
      fs.symlinkSync(folder, path.dirname(old), "junction");
      const answer = await onDevice(later, (client) => client["client undo"]({ client: "codex-cli" }));
      expect(answer).toEqual({ state: "client_managed", destination: old, reason: "shared_file", receipt: expect.any(String), step: expect.objectContaining({ key: "mcp_servers.ownmcp" }) });
    });

    test("names the entry that stays at the new path when both paths were names of one file", async () => {
      const { where, fileOf } = shared("shared-hard-link", ["codex-cli"]);
      await onDevice(where, (client) => onWork(client, ["codex-cli"]));
      const later = movedTo(where, "CODEX_HOME");
      const file = destinationIn(later, definition("codex-cli"));
      fs.linkSync(fileOf("codex-cli"), file);
      const answer = await onDevice(later, (client) => client["client undo"]({ client: "codex-cli" }));
      expect({ answer, stays: textIn(file)?.includes("ownmcp") }).toEqual({ answer: expect.objectContaining({ state: "client_managed", destination: file }), stays: true });
    });

    test.skipIf(process.platform === "win32").each([
      ["the folder of an assistant", false, "old", { state: "entry_left", reason: "unreadable" }],
      ["the old folder of an assistant whose settings have moved", true, "old", { state: "client_managed", alsoLeft: "unreadable" }],
      ["the new folder of an assistant whose settings have moved", true, "new", { state: "entry_left", reason: "unreadable" }],
    ] as const)("answers when OwnMCP cannot open %s", async (_, moves, locked, expected) => {
      const { where, fileOf } = shared("shared-locked", ["codex-cli"]);
      await onDevice(where, (client) => onWork(client, ["codex-cli"]));
      const later = moves ? movedTo(where, "CODEX_HOME") : where;
      const places = { old: fileOf("codex-cli"), new: destinationIn(later, definition("codex-cli")) };
      if (moves) fs.copyFileSync(places.old, places.new);
      const folder = path.dirname(places[locked]);
      fs.chmodSync(folder, 0);
      try {
        const answer = await onDevice(later, (client) => client["client undo"]({ client: "codex-cli" }));
        expect(answer).toEqual(expect.objectContaining(expected.state === "client_managed" ? { ...expected, destination: places.new } : expected));
      } finally {
        fs.chmodSync(folder, 0o700);
      }
    });

    test("closes the access of the chosen assistant alone while its folder does not answer, and leaves the entry of another profile there", async () => {
      const where = rootIn("undo-silent");
      const [codex, claude] = ["codex-cli", "claude-code"] as const;
      for (const id of [codex, claude]) prepareDirectory(where, definition(id));
      installVendor(where, codex);
      const file = destinationIn(where, definition(codex));
      const drive = driveAt(path.dirname(file));
      const closed = (client: Client) => Effect.map(client["client list"]({ profilesOnly: true }), ({ profiles }) => profiles.filter(({ disconnected }) => disconnected === true).map(({ id }) => id));
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            for (const id of [codex, claude]) yield* client["client connect"]({ client: id });
            fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`"${codex}"`, `"${claude}"`));
            yield* drive.stop;
            const undo = yield* client["client undo"]({ client: codex });
            const during = yield* closed(client);
            yield* drive.answer;
            const { registration } = yield* client["client setup"]({}).pipe(
              Effect.flatMap(({ clients }) => Effect.fromNullishOr(clients.find((one) => one.client === codex))),
              Effect.repeat({ until: ({ registration: { state } }) => state !== "not_answering", schedule: Schedule.spaced("10 millis") }),
            );
            return { undo, during, then: yield* closed(client), registration };
          }),
        undefined,
        { reach: drive.reach() },
      );
      expect(seen).toEqual({ undo: { state: "entry_left", reason: "unreadable" }, during: [codex], then: [codex], registration: { state: "valid", profile: claude } });
    });

    test.each([
      ["for the first time", { before: false, access: [], state: "changed" }],
      ["again after a disconnect", { before: true, access: ["closed"], state: "valid" }],
    ] as const)("a connect %s that a silent folder stops opens no access, and the next one connects the assistant", async (_, { before, access, state }) => {
      const where = rootIn("connect-silent");
      const codex = "codex-cli";
      prepareDirectory(where, definition(codex));
      const drive = driveAt(path.dirname(destinationIn(where, definition(codex))));
      let stops = false;
      const shown = (client: Client) =>
        Effect.gen(function* () {
          const { profiles } = yield* client["client list"]({ profilesOnly: true });
          const { clients } = yield* client["client setup"]({});
          return { access: profiles.flatMap(({ id, disconnected }) => (id === codex ? [disconnected === true ? "closed" : "open"] : [])), state: clients.find((one) => one.client === codex)?.registration.state };
        });
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            if (before) {
              yield* client["client connect"]({ client: codex });
              yield* client["client undo"]({ client: codex });
            }
            stops = true;
            const { _tag } = yield* Effect.flip(client["client connect"]({ client: codex }));
            stops = false;
            const during = yield* shown(client);
            yield* drive.answer;
            const after = yield* shown(client).pipe(Effect.repeat({ until: ({ state }) => state !== "not_answering", schedule: Schedule.spaced("10 millis") }));
            const again = yield* client["client connect"]({ client: codex });
            return { _tag, during, after, again: again.state, then: yield* shown(client) };
          }),
        undefined,
        { reach: drive.reach(), reached: (point) => (stops && point === "connect:linked" ? drive.stop : Effect.void) },
      );
      expect(seen).toEqual({ _tag: "ConfigUnreadable", during: { access: [...access], state: "not_answering" }, after: { access: [...access], state }, again: "already_registered", then: { access: ["open"], state: "valid" } });
    });

    test("ends at the old place after a crash, and names the entry at the new one", async () => {
      const { where, fileOf } = shared("shared-crash", ["claude-code"]);
      await onDevice(where, (client) => onWork(client, ["claude-code"]));
      const later = movedTo(where, "CLAUDE_CONFIG_DIR");
      const file = destinationIn(later, definition("claude-code"));
      fs.copyFileSync(fileOf("claude-code"), file);
      const crash = (point: Point) => (point === "undo:intent" ? Effect.die(new Error("crash")) : Effect.void);
      await expect(undoIn(later, "claude-code", { reached: crash })).rejects.toThrow("crash");
      const answer = await Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(later), ({ reconcile, undo }) => Effect.andThen(reconcile, undo({ client: definition("claude-code") })))));
      expect({ answer, old: textIn(fileOf("claude-code")) }).toEqual({ answer: expect.objectContaining({ state: "client_managed", destination: file }), old: null });
    });

    test("names our entry at the new place beside a changed one at the old place", async () => {
      const { where, fileOf } = shared("shared-changed", ["codex-cli", "grok-build"]);
      await onDevice(where, (client) => onWork(client, ["codex-cli", "grok-build"]));
      const old = fileOf("codex-cli");
      const later = movedTo(where, "CODEX_HOME");
      const file = destinationIn(later, definition("codex-cli"));
      fs.copyFileSync(old, file);
      fs.writeFileSync(old, '[mcp_servers.ownmcp]\ncommand = "other"\n');
      const seen = await onDevice(later, (client) =>
        Effect.gen(function* () {
          const { otherEntries } = yield* client["client undo"]({ client: "grok-build", others: true });
          return { otherEntries, alone: yield* client["client undo"]({ client: "codex-cli" }) };
        }),
      );
      expect(seen).toEqual({
        otherEntries: [
          { client: "codex-cli", entry: "left", destination: file },
          { client: "codex-cli", entry: "changed" },
        ],
        alone: expect.objectContaining({ state: "client_managed", destination: file, alsoLeft: "changed" }),
      });
    });

    test("names the settings and the extension of an assistant that starts OwnMCP from both", async () => {
      const { where, extensionOn } = extended("shared-both");
      const settings = destinationIn(where, definition("claude-desktop"), claudeOn);
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            yield* connectsAs(client, "claude-code", "work");
            yield* client["client connect"]({ client: "claude-desktop", profile: "work" });
            const extension = extensionOn("work");
            fs.writeFileSync(settings, JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args: ["--client-profile", "work", "--installation", installationOf(where)] } } }));
            const { otherEntries } = yield* client["client undo"]({ client: "claude-code", others: true });
            return { extension, otherEntries, alone: yield* client["client undo"]({ client: "claude-desktop" }) };
          }),
        undefined,
        inClaudeApp,
      );
      expect(seen).toEqual({
        extension: seen.extension,
        otherEntries: [
          { client: "claude-desktop", entry: "left", destination: settings },
          { client: "claude-desktop", entry: "extension", destination: seen.extension },
        ],
        alone: expect.objectContaining({ state: "client_managed", reason: "shared_file", destination: settings, alsoThere: [{ destination: seen.extension, reason: "extension", step: expect.objectContaining({ kind: "remove" }) }] }),
      });
    });

    test.each([
      ["keeps the file for an extension of a profile that stays open", "private", true],
      ["deletes the file for an extension of the profile that ends", "work", false],
    ] as const)("%s", async (_, latest, kept) => {
      const { where, extensionOn } = extended("shared-bundle");
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            yield* connectsAs(client, "claude-code", "work");
            yield* client["client connect"]({ client: "claude-desktop", profile: "work" });
            extensionOn("work");
            yield* client["client connect"]({ client: "claude-desktop", profile: latest });
            yield* client["client undo"]({ client: "claude-code", others: true });
            return fs.existsSync(bundleIn(where.data));
          }),
        undefined,
        inClaudeApp,
      );
      expect(seen).toBe(kept);
    });
  });

  test("an undo leaves a profile that the assistant gave up in an earlier undo, and the list names who has each profile now", async () => {
    const { answer } = await served(store(), (client) =>
      Effect.gen(function* () {
        yield* connectsAs(client, "claude-code", "work");
        const first = yield* client["client list"]({});
        yield* client["client undo"]({ client: "claude-code" });
        yield* connectsAs(client, "codex-cli", "work");
        yield* client["client undo"]({ client: "claude-code" });
        const second = yield* client["client list"]({});
        return [first, second].map(({ profiles }) => profiles.map(({ id, programs = [], disconnected = false }) => [id, programs, disconnected]));
      }),
    );
    expect(answer).toEqual([
      [["default", [], false], ["work", ["claude-code"], false]],
      [["default", [], false], ["work", ["codex-cli"], false]],
    ]);
  });

  test("an undo ends the profile of every extension in the Claude app, and says that one is left after the settings entry is gone", async () => {
    const where = rootIn("two-entries");
    const claude = definition("claude-desktop");
    const options: Options = { on: claudeOn, qualified: false };
    const launch = (profile: string) => ({ command: where.command, args: ["--client-profile", profile, "--installation", installationOf(where)] });
    fs.writeFileSync(
      path.join(where.data, "profiles.json"),
      JSON.stringify({ profiles: ["default", "work", "private"].map((id) => ({ id, desktopControl: true })), chosen: { "claude-desktop": "work" }, connected: { "claude-desktop": ["work"] } }),
    );
    const installed = installExtension(where, JSON.stringify({ server: { mcp_config: launch("private") } }));
    const file = destinationIn(where, claude, claudeOn);
    prepareDirectory(where, claude, claudeOn);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: launch("work") } }));
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const first = yield* client["client undo"]({ client: "claude-desktop" });
          const ended = yield* endedIn(client);
          fs.writeFileSync(file, "{}");
          return { first, ended, second: yield* client["client undo"]({ client: "claude-desktop" }) };
        }),
      undefined,
      options,
    );
    expect(seen).toEqual({
      first: expect.objectContaining({ state: "client_managed", reason: "shared_file", destination: file, closedProfile: "private" }),
      ended: ["work", "private"],
      second: expect.objectContaining({ state: "client_managed", reason: "extension", destination: installed }),
    });
  });

  describe("the settings file of the Claude app from the MSIX", () => {
    windowsPlacesHere();
    const claude = definition("claude-desktop");
    const options: Options = { on: "win32", qualified: false };
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const own = "claude-desktop";

    type Hand = { readonly profile?: string; readonly program?: string; readonly text?: string };

    const prepared = (label: string, { exe, msix, used = true }: { readonly exe?: Hand; readonly msix?: Hand; readonly used?: boolean }) => {
      const where = rootIn(label);
      const [read = ""] = readOnlySettingsIn(where);
      const written = destinationIn(where, claude, "win32");
      const textOf = ({ profile, program = where.command, text }: Hand) =>
        text ?? `\uFEFF{\n  // by hand\n  "mcpServers": ${JSON.stringify({ other: { command: "other" }, ownmcp: { command: program, args: [...(profile === undefined ? [] : ["--client-profile", profile]), "--installation", installationOf(where)] } })}\n}`;
      for (const [file, hand] of [[written, exe], [read, msix]] as const) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (hand !== undefined) fs.writeFileSync(file, file === read ? textOf(hand) : textOf(hand).replace(/^\uFEFF|  \/\/ by hand\n/gu, ""));
      }
      const seen = (id: string) => ({ id, desktopControl: true, ...(used || id === own ? { label: "claude-ai", usedAt: yesterday } : {}) });
      fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: ["default", "work", own].map(seen), chosen: { [own]: own }, connected: { [own]: [own] } }));
      const before = fs.existsSync(read) ? fs.readFileSync(read) : undefined;
      const untouched = () => ({
        same: before !== undefined && fs.readFileSync(read).equals(before),
        beside: fs.readdirSync(path.dirname(read)),
        recorded: ["roaming", "Claude-Data"].filter((folder) => fs.readdirSync(where.data).some((name) => name.startsWith("clients.sqlite") && fs.readFileSync(path.join(where.data, name)).includes(folder))),
      });
      return { where, read, written, untouched };
    };

    const kept = { same: true, beside: ["claude_desktop_config.json"], recorded: ["roaming"] };

    const undoOf = (client: Client) => Effect.all({ answer: client["client undo"]({ client: "claude-desktop" }), ended: endedIn(client) });

    const left = (file: string) => ({ state: "client_managed", reason: "shared_file", destination: file, step: expect.objectContaining({ kind: "remove", key: "mcpServers.ownmcp" }) });

    test.each([
      ["another profile", { profile: "work" }, true, "work"],
      ["no profile, and the default was used yesterday", {}, true, "default"],
      ["no profile, and the default was never used", {}, false, "default"],
    ] as const)("an undo ends the profile of an entry by hand that names %s, and names the file without touching it", async (_, msix, used, ended) => {
      const { where, read, untouched } = prepared("msix-hand", { msix, used });
      const seen = await onDevice(where, undoOf, undefined, options);
      expect({ ...seen, ...untouched() }).toEqual({ answer: expect.objectContaining({ ...left(read), closedProfile: ended }), ended: expect.arrayContaining([own, ended]), ...kept });
      expect(seen.ended).toHaveLength(2);
    });

    test("an undo ends both profiles when both files have an entry, and names one after the other", async () => {
      const { where, read, written, untouched } = prepared("msix-both", { exe: { profile: "work" }, msix: { profile: "default" } });
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            const first = yield* undoOf(client);
            fs.writeFileSync(written, "{}");
            return { first, second: yield* client["client undo"]({ client: "claude-desktop" }) };
          }),
        undefined,
        options,
      );
      expect({ ...seen, ...untouched() }).toEqual({ first: { answer: expect.objectContaining(left(written)), ended: ["default", "work", own] }, second: expect.objectContaining(left(read)), ...kept });
    });

    test.each([
      ["that OwnMCP cannot read", { text: "{" }, "unreadable"],
      ["whose entry starts another program", { profile: "work", program: "C:\\other.exe" }, "changed"],
    ] as const)("an undo ends no profile for a file %s, and says that an entry may be left", async (_, msix, reason) => {
      const { where, untouched } = prepared("msix-foreign", { msix });
      const seen = await onDevice(where, undoOf, undefined, options);
      expect({ ...seen, ...untouched() }).toEqual({ answer: expect.objectContaining({ state: "entry_left", reason }), ended: [own], ...kept });
    });

    const twice = (where: Root) => {
      const launch = (profile: string) => JSON.stringify({ command: where.command, args: ["--client-profile", profile, "--installation", installationOf(where)] });
      return `{"mcpServers":{"ownmcp":${launch(own)},"ownmcp":${launch("work")}}}`;
    };

    const throughCmd = (where: Root) => JSON.stringify({ mcpServers: { ownmcp: { command: "cmd", args: ["/c", where.command, "--client-profile", "work"] } } });

    test.each([
      ["our extension stands beside an entry by hand that is there twice", "extension", twice, "unreadable"],
      ["our extension stands beside an entry by hand that starts OwnMCP through cmd", "extension", throughCmd, "changed"],
      ["our entry in the other file stands beside an entry by hand that is there twice", "shared_file", twice, "unreadable"],
    ] as const)("an undo keeps its step and says that access may be left when %s", async (_, reason, textIn, alsoLeft) => {
      const { where, read, written, untouched } = prepared("msix-beside", { msix: { text: "" }, ...(reason === "shared_file" ? { exe: { profile: own } } : {}) });
      fs.writeFileSync(read, textIn(where));
      const before = fs.readFileSync(read);
      const destination = reason === "extension" ? installExtension(where, JSON.stringify({ server: { mcp_config: { command: where.command, args: ["--client-profile", own, "--installation", installationOf(where)] } } }), 0, "win32") : written;
      const { answer, ended } = await onDevice(where, undoOf, undefined, options);
      expect({ answer, ended, same: fs.readFileSync(read).equals(before), recorded: untouched().recorded }).toEqual({
        answer: expect.objectContaining({ state: "client_managed", reason, destination, step: expect.objectContaining({ kind: "remove" }), alsoLeft }),
        ended: [own],
        same: true,
        recorded: ["roaming"],
      });
    });

    test("a connect asks before it gives the closed profile of an entry by hand back, names a file it cannot read, and touches neither", async () => {
      const { where, read, untouched } = prepared("msix-connect", { msix: { profile: "work" } });
      const connects = (client: Client, others: boolean) => client["client connect"]({ client: "codex-cli", profile: "work", others });
      const seen = await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            yield* client["client undo"]({ client: "claude-desktop" });
            const refused = yield* Effect.flip(connects(client, false));
            const same = untouched();
            fs.writeFileSync(read, "{");
            return { refused, same, unread: yield* Effect.flip(connects(client, false)) };
          }),
        undefined,
        options,
      );
      expect(seen).toEqual({
        refused: expect.objectContaining({ paths: ["/others"], profile: { id: "work", returning: [own], unread: [] } }),
        same: kept,
        unread: expect.objectContaining({ paths: ["/others"], profile: { id: "work", returning: [], unread: [own] } }),
      });
    });

    test("a connect of the Claude app finds an entry by hand that is right, and leaves the file as it is", async () => {
      const { where, read, untouched } = prepared("msix-again", { msix: { profile: own } });
      const answer = await onDevice(where, (client) => client["client connect"]({ client: "claude-desktop" }), undefined, options);
      expect({ answer, ...untouched() }).toEqual({ answer: expect.objectContaining({ state: "already_configured", destination: read }), ...kept });
    });
  });

  test("an undo names an assistant that moved to another profile while its settings still name this one", async () => {
    const { answer } = await served(
      store(),
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, "claude-code", "work");
          yield* connectsAs(client, "codex-cli", "work");
          yield* connectsAs(client, "codex-cli", "private");
          return { refused: yield* Effect.flip(client["client undo"]({ client: "claude-code" })), ended: yield* endedIn(client) };
        }),
      { "claude-code": ["work"], "codex-cli": ["work"] },
    );
    expect(answer).toEqual({ refused: expect.objectContaining({ paths: ["/others"], alsoEnds: ["codex-cli"], details: [{ origin: "core", text: expect.stringContaining("Codex (codex-cli)") }] }), ended: [] });
  });

  test("an undo ends the profile from before a move also when the file has no list of the profiles yet", async () => {
    const file = store();
    fs.writeFileSync(file, JSON.stringify({ profiles: ["default", "claude-code"].map((id) => ({ id, desktopControl: true })), chosen: { "claude-code": "claude-code" } }));
    const { answer } = await served(file, (client) => Effect.andThen(connectsAs(client, "claude-code", "work"), Effect.andThen(client["client undo"]({ client: "claude-code" }), endedIn(client))));
    expect(answer).toEqual(["claude-code", "work"]);
  });

  test("a connect that would give a disconnected assistant its access back changes nothing and names it, until the caller says so", async () => {
    const { answer } = await served(
      store(),
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, "claude-code", "work");
          const shared = yield* connectsAs(client, "codex-cli", "work");
          yield* client["client undo"]({ client: "claude-code", others: true });
          const refused = yield* Effect.flip(connectsAs(client, "codex-cli", "work"));
          const before = yield* endedIn(client);
          const again = yield* client["client connect"]({ client: "codex-cli", profile: "work", others: true });
          return { shared: shared.state, refused, before, again, after: yield* endedIn(client) };
        }),
      { "claude-code": ["work"] },
    );
    expect(answer).toEqual({
      shared: "already_configured",
      refused: { _tag: "InputInvalid", paths: ["/others"], profile: { id: "work", returning: ["claude-code"], unread: [] }, details: [{ origin: "core", text: expect.stringContaining("Claude Code (claude-code)") }] },
      before: ["work"],
      again: expect.objectContaining({ state: "already_configured", alsoConnected: ["claude-code"] }),
      after: [],
    });
  });

  describe("a connect to a closed profile after the settings of Codex have moved", () => {
    const own = (file: string) => fs.appendFileSync(file, "startup_timeout_sec = 30\n");
    const returning = expect.objectContaining({ paths: ["/others"], profile: { id: "work", returning: ["codex-cli"], unread: [] } });
    const unread = expect.objectContaining({ paths: ["/others"], profile: { id: "work", returning: [], unread: ["codex-cli"] } });

    test.each([
      ["asks about the entry that OwnMCP wrote and a person changed", "codex-cli", true, own, returning],
      ["asks about the entry that a person added for the Codex app", "codex-desktop", false, () => {}, returning],
      ["asks about settings that nobody can read", "codex-cli", true, (file: string) => fs.writeFileSync(file, "[mcp_servers.ownmcp\n"), unread],
      ["asks nothing once the entry is gone", "codex-cli", true, (file: string) => fs.rmSync(file), "applied"],
    ] as const)("%s", async (_, assistant, qualified, change, expected) => {
      const where = rootIn("client-connect-moved");
      for (const id of ["claude-code", "codex-cli"] as const) prepareDirectory(where, definition(id));
      const file = destinationIn(where, definition("codex-cli"));
      await onDevice(
        where,
        (client) =>
          Effect.gen(function* () {
            const connected = yield* connectsAs(client, assistant, "work");
            if (connected.state === "client_managed") fs.writeFileSync(file, connected.step.entry ?? "");
          }),
        undefined,
        { qualified },
      );
      change(file);
      const before = fs.existsSync(file) && fs.readFileSync(file, "utf8");
      const later = { ...where, surroundings: { ...where.surroundings, variables: { CODEX_HOME: fs.mkdtempSync(path.join(where.root, "moved-")) } } };
      const seen = await onDevice(later, (client) =>
        Effect.gen(function* () {
          yield* client["client undo"]({ client: "codex-cli" });
          const again = yield* Effect.result(connectsAs(client, "claude-code", "work"));
          return { again: Result.isFailure(again) ? again.failure : again.success.state, ended: yield* endedIn(client) };
        }),
      );
      expect({ ...seen, same: (fs.existsSync(file) && fs.readFileSync(file, "utf8")) === before }).toEqual({ again: expected, ended: expected === "applied" ? [] : ["work"], same: true });
    });

    const twoFolders = () => {
      const where = rootIn("client-connect-folders");
      for (const id of ["claude-code", "codex-cli"] as const) prepareDirectory(where, definition(id));
      const moved = fs.mkdtempSync(path.join(where.root, "moved-"));
      const file = destinationIn(where, definition("codex-cli"));
      return { where, file, moved: { ...where, surroundings: { ...where.surroundings, variables: { CODEX_HOME: moved } } }, movedFile: path.join(moved, path.basename(file)) };
    };

    const byHand = (client: Client, file: string, profile: string, id: "claude-code" | "codex-cli" = "codex-cli") =>
      Effect.map(connectsAs(client, id, profile), (step) => fs.writeFileSync(file, step.state === "client_managed" ? (step.step.entry ?? "") : ""));

    test.each([
      ["the new folder", ({ where, file, moved, movedFile }: ReturnType<typeof twoFolders>) => ({ first: where, from: file, last: moved, to: movedFile })],
      ["the usual folder", ({ where, file, moved, movedFile }: ReturnType<typeof twoFolders>) => ({ first: moved, from: movedFile, last: where, to: file })],
    ])("asks about the entry in %s, where a person disconnected Codex, once Codex has its first folder again", async (_, folders) => {
      const { first, from, last, to } = folders(twoFolders());
      await onDevice(first, (client) => connectsAs(client, "codex-cli", "work"));
      fs.renameSync(from, to);
      await onDevice(last, (client) => client["client undo"]({ client: "codex-cli" }));
      expect(await onDevice(first, (client) => Effect.flip(connectsAs(client, "claude-code", "work")))).toEqual(returning);
    });

    test("asks about the entry of a connect that is older than the list of places", async () => {
      const { where, file, moved } = twoFolders();
      await onDevice(where, (client) => connectsAs(client, "codex-desktop", "work"));
      own(file);
      const db = new Database(path.join(where.data, "clients.sqlite"));
      db.exec("DROP TABLE place");
      db.close();
      expect(await onDevice(moved, (client) => Effect.andThen(client["client undo"]({ client: "codex-cli" }), Effect.flip(connectsAs(client, "claude-code", "work"))))).toEqual(returning);
    });

    test("reads the former folders of two assistants at the same time, and only for a closed profile", async () => {
      const { where, file, moved } = twoFolders();
      prepareDirectory(where, definition("grok-build"));
      const claude = destinationIn(where, definition("claude-code"));
      await onDevice(where, (client) => Effect.andThen(byHand(client, file, "work"), byHand(client, claude, "work", "claude-code")), undefined, { qualified: false });
      const later = { ...moved, surroundings: { ...moved.surroundings, variables: { ...moved.surroundings.variables, CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(where.root, "moved-")) } } };
      const former = new Map([file, claude].map((name) => [name, Promise.withResolvers<void>()]));
      const asked: string[] = [];
      const contents: NonNullable<Options["contents"]> = async (name) => {
        const own = former.get(name);
        if (own === undefined) return { _tag: "Absent" };
        asked.push(name);
        own.resolve();
        await Promise.all([...former.values()].map(({ promise }) => promise));
        return { _tag: "Present", text: fs.readFileSync(name, "utf8") };
      };
      const seen = await onDevice(
        later,
        (client) =>
          Effect.gen(function* () {
            yield* connectsAs(client, "grok-build", "work");
            const whileOpen = asked.length;
            yield* client["client undo"]({ client: "codex-cli", others: true });
            yield* client["client undo"]({ client: "claude-code" });
            yield* client["client undo"]({ client: "grok-build" });
            return { whileOpen, again: yield* Effect.flip(connectsAs(client, "grok-build", "work")) };
          }),
        undefined,
        { contents, qualified: false },
      );
      expect(seen).toEqual({ whileOpen: 0, again: expect.objectContaining({ profile: { id: "work", returning: ["claude-code", "codex-cli"], unread: [] } }) });
    });

    test("says after a yes that Codex has its access back only when its present settings name the profile", async () => {
      const { where, file, moved, movedFile } = twoFolders();
      await onDevice(where, (client) => byHand(client, file, "work"), undefined, { qualified: false });
      const seen = await onDevice(
        moved,
        (client) =>
          Effect.gen(function* () {
            yield* byHand(client, movedFile, "codex-cli");
            yield* connectsAs(client, "claude-code", "work");
            yield* client["client undo"]({ client: "claude-code" });
            const asked = yield* Effect.flip(connectsAs(client, "claude-code", "work"));
            const { state, ...answer } = yield* client["client connect"]({ client: "claude-code", profile: "work", others: true });
            return { asked, alsoConnected: "alsoConnected" in answer ? answer.alsoConnected : [], ended: yield* endedIn(client) };
          }),
        undefined,
        { qualified: false },
      );
      expect(seen).toEqual({ asked: returning, alsoConnected: [], ended: [] });
    });

    test("ends the access at a disconnect and asks at a connect when the former folder never answers", async () => {
      const { where, file, moved } = twoFolders();
      await onDevice(where, (client) => Effect.andThen(connectsAs(client, "codex-cli", "work"), connectsAs(client, "claude-code", "work")));
      const contents: NonNullable<Options["contents"]> = (asked) => (asked === file ? new Promise(() => {}) : Promise.resolve({ _tag: "Absent" }));
      const seen = await onDevice(
        moved,
        (client) =>
          Effect.gen(function* () {
            yield* client["client undo"]({ client: "claude-code", others: true });
            const ended = yield* endedIn(client);
            yield* client["client undo"]({ client: "codex-cli" });
            return { ended, again: yield* Effect.flip(connectsAs(client, "claude-code", "work")) };
          }),
        undefined,
        { contents, formerWait: 100 },
      );
      expect(seen).toEqual({ ended: ["work"], again: unread });
    });

    test("says that Codex lost its access only when its present settings name the profile", async () => {
      const { where, file, moved, movedFile } = twoFolders();
      await onDevice(where, (client) => byHand(client, file, "work"), undefined, { qualified: false });
      const seen = await onDevice(
        moved,
        (client) =>
          Effect.gen(function* () {
            yield* byHand(client, movedFile, "codex-cli");
            yield* connectsAs(client, "claude-code", "work");
            const { alsoDisconnected = [] } = yield* client["client undo"]({ client: "claude-code" });
            return { alsoDisconnected, ended: yield* endedIn(client) };
          }),
        undefined,
        { qualified: false },
      );
      expect(seen).toEqual({ alsoDisconnected: [], ended: ["work"] });
    });
  });

  test("a disconnect ends the access although the list of operations is damaged", async () => {
    const where = rootIn("client-connect-damaged");
    prepareDirectory(where, definition("codex-cli"));
    await onDevice(where, (client) => connectsAs(client, "codex-cli", "work"));
    const list = path.join(where.data, "clients.sqlite");
    const db = new Database(list);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const size = db.query<{ readonly page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
    const pages = db.query<{ readonly rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE rootpage > 1").all();
    db.close();
    const handle = fs.openSync(list, "r+");
    for (const { rootpage } of pages) fs.writeSync(handle, Buffer.alloc(size, 0xff), 0, size, (rootpage - 1) * size);
    fs.closeSync(handle);
    await onDevice(where, (client) => client["client undo"]({ client: "codex-cli" })).catch(() => undefined);
    const other = { ...where, data: path.join(where.root, "other") };
    expect(await onDevice(other, endedIn, path.join(where.data, "profiles.json"))).toEqual(["work"]);
  });

  test("an assistant that asks for a closed profile learns nothing about it and changes nothing, also when it says yes", async () => {
    const file = store();
    await served(file, (client) =>
      Effect.andThen(connectsAs(client, "claude-code", "work"), Effect.andThen(connectsAs(client, "codex-cli", "work"), client["client undo"]({ client: "claude-code", others: true }))),
    );
    const { answer } = await served(file, (client) => Effect.forEach([false, true], (others) => Effect.flip(client["client connect"]({ client: "codex-cli", profile: "work", others }))), {}, actingAs("home"));
    const { answer: ended } = await served(file, endedIn);
    expect({ answer, ended }).toEqual({ answer: [{ _tag: "GrantDenied" }, { _tag: "GrantDenied" }], ended: ["work"] });
  });

  const grokOn = (where: Root, profile: string, command = where.command) => `"mcpServers": { "ownmcp": ${JSON.stringify({ command, args: ["--client-profile", profile, "--installation", installationOf(where)] })} }`;

  test.each([
    ["names an assistant whose settings cannot be read", () => "{ not json", { question: "OwnMCP cannot read the settings of Grok Build (grok-build). If Grok Build still uses this profile, it gets its access back too.", returning: [], unread: ["grok-build"] }],
    ["names an assistant whose settings have comments and name the profile", (where: Root) => `{ // mine\n ${grokOn(where, "work")}, }`, { question: "it also belongs to Grok Build (grok-build), which would get its access back too.", returning: ["grok-build"], unread: [] }],
    ["names an assistant whose settings name the command without its folder", (where: Root) => `{ ${grokOn(where, "work", process.platform === "win32" ? "OwnMCP-Stdio" : "ownmcp-stdio")} }`, { question: "it also belongs to Grok Build (grok-build), which would get its access back too.", returning: ["grok-build"], unread: [] }],
    ["names an assistant whose settings name the command in another folder", (where: Root) => `{ ${grokOn(where, "work", path.join(where.root, "older", path.basename(where.command)))} }`, { question: "it also belongs to Grok Build (grok-build), which would get its access back too.", returning: ["grok-build"], unread: [] }],
    ["asks nothing when the settings name another command", (where: Root) => `{ ${grokOn(where, "work", "theirs-stdio")} }`, undefined],
    ["asks nothing when settings with comments name another profile", (where: Root) => `{ // mine\n ${grokOn(where, "grok-build")}, }`, undefined],
    ["asks nothing when settings with comments have no entry", () => "{ // mine\n }", undefined],
    ["asks nothing when a settings file is empty", () => "", undefined],
  ])("a connect to a closed profile %s, and asks nothing once the profile is open", async (_, settings, asks) => {
    const where = rootIn("client-connect-others");
    const file = destinationIn(where, definition("grok-build"));
    for (const id of ["grok-build", "claude-code"] as const) prepareDirectory(where, definition(id));
    fs.writeFileSync(file, `{ ${grokOn(where, "work")} }`);
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* connectsAs(client, "claude-code", "work");
        yield* client["client connect"]({ client: "grok-build", profile: "work" });
        yield* client["client undo"]({ client: "grok-build", others: true });
        fs.writeFileSync(file, settings(where));
        const asked = yield* Effect.result(connectsAs(client, "claude-code", "work"));
        const whileAsked = yield* endedIn(client);
        if (Result.isFailure(asked)) yield* client["client connect"]({ client: "claude-code", profile: "work", others: true });
        yield* connectsAs(client, "claude-code", "work");
        return { refusal: Result.isFailure(asked) ? asked.failure : undefined, whileAsked, after: yield* endedIn(client) };
      }),
    );
    expect(seen).toEqual({
      refusal: asks === undefined ? undefined : { _tag: "InputInvalid", paths: ["/others"], profile: { id: "work", returning: asks.returning, unread: asks.unread }, details: [{ origin: "core", text: expect.stringContaining(`${asks.question} Nothing was changed.`) }] },
      whileAsked: asks === undefined ? [] : ["work"],
      after: [],
    });
  });

  test("a connect of an assistant to its own closed profile asks nothing when no other settings name it", async () => {
    const { answer } = await served(
      store(),
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, "claude-code", "work");
          yield* client["client undo"]({ client: "claude-code" });
          yield* connectsAs(client, "claude-code");
          return yield* endedIn(client);
        }),
      { "claude-code": ["work"], "codex-cli": ["codex-cli"] },
    );
    expect(answer).toEqual([]);
  });

  test.each([
    ["a program with the same name used it yesterday", "claude-code", 1, "default"],
    ["another program used it yesterday", "codex-mcp-client", 1, undefined],
    ["a program with the same name used it last 31 days ago", "claude-code", 31, undefined],
  ])("an undo hints at the default profile when %s: %s, %i days", async (_, label, days, maybeByHand) => {
    const file = store();
    const usedAt = new Date(Date.now() - days * 86_400_000).toISOString();
    const profiles = [
      { id: "default", label, usedAt, desktopControl: true },
      { id: "claude-code", label: "claude-code", usedAt, desktopControl: true },
    ];
    fs.writeFileSync(file, JSON.stringify({ profiles, chosen: { "claude-code": "claude-code" } }));
    const { answer } = await served(file, (client) => Effect.all({ undone: client["client undo"]({ client: "claude-code" }), ended: endedIn(client) }));
    expect({ hint: answer.undone.maybeByHand, ended: answer.ended }).toEqual({ hint: maybeByHand, ended: ["claude-code"] });
  });

  test("an undo ends the profile that an entry written by hand with the command alone names, and leaves that entry", async () => {
    const where = rootIn("client-undo-by-hand");
    prepareDirectory(where, definition("grok-build"));
    const file = destinationIn(where, definition("grok-build"));
    const byHand = `{ ${grokOn(where, "work", "ownmcp-stdio")} }`;
    fs.writeFileSync(file, byHand);
    fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: ["default", "work"].map((id) => ({ id, desktopControl: true })) }));
    const seen = await onDevice(where, (client) => Effect.all({ undone: client["client undo"]({ client: "grok-build" }), ended: endedIn(client) }));
    expect({ ...seen, kept: fs.readFileSync(file, "utf8") === byHand }).toEqual({ undone: { state: "entry_left", reason: "changed", closedProfile: "work" }, ended: ["work"], kept: true });
  });

  test("an undo ends the access also when the settings of the assistant cannot be read, and says what is left", async () => {
    const where = rootIn("client-undo-unreadable");
    prepareDirectory(where, definition("grok-build"));
    const file = destinationIn(where, definition("grok-build"));
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args: ["--client-profile", "grok-build", "--installation", installationOf(where)] } } }));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* client["client connect"]({ client: "grok-build" });
        fs.writeFileSync(file, "{ not json");
        return { undone: yield* client["client undo"]({ client: "grok-build" }), ended: yield* endedIn(client) };
      }),
    );
    expect(seen).toEqual({ undone: { state: "entry_left", reason: "unreadable" }, ended: ["grok-build"] });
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

  test.each([
    ["that names the profile the owner chose", ["--client-profile", "work", "--installation", "abcdefghijklmnopqrstuvwxyz"], undefined, "work"],
    ["that names a profile the owner never chose", ["--client-profile=stray", "--installation=abcdefghijklmnopqrstuvwxyz"], undefined, "work"],
    ["that names no installation and no profile", [], undefined, "work"],
    ["when the caller names another profile", ["--client-profile", "work"], "other", "other"],
  ])("replaces an entry of another installation %s, with the restricted profile as it was", async (_, args, profile, carried) => {
    const where = rootIn("client-connect-outdated");
    prepareDirectory(where, definition("grok-build"));
    const file = destinationIn(where, definition("grok-build"));
    const outdated = JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args } } });
    fs.writeFileSync(file, outdated);
    fs.writeFileSync(
      path.join(where.data, "profiles.json"),
      JSON.stringify({ profiles: ["default", "work"].map((id) => ({ id, desktopControl: false })), grants: ["default", "work"].map((id) => closedGrant(stdio(id))), chosen: { "grok-build": "work" } }),
    );
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        const answer = yield* client["client connect"]({ client: "grok-build", ...(profile === undefined ? {} : { profile }) });
        return { answer, profiles: yield* listed(client), grant: (yield* grantOf(client, carried)).grant };
      }),
    );
    expect({ ...seen, kept: fs.readFileSync(file, "utf8") === outdated }).toEqual({
      answer: {
        state: "client_managed",
        destination: file,
        reason: "replacement",
        step: { kind: "add", key: "mcpServers.ownmcp.args", entry: `["--client-profile", "${carried}", "--installation", "${installationOf(where)}"]\n`, after: definition("grok-build").after },
        profile: carried,
        ...(carried === "other" ? {} : { withoutAccess: carried }),
      },
      profiles: [["default", false], ["work", false], ...(carried === "other" ? [["other", true]] : [])],
      grant: carried === "other" ? freshGrant(stdio("other")) : closedGrant(stdio(carried)),
      kept: true,
    });
  });

  test("makes the missing profile of its own entry that has more than the arguments, with Read and write, and leaves the entry as it was", async () => {
    const where = rootIn("client-connect-extras");
    prepareDirectory(where, definition("grok-build"));
    const file = destinationIn(where, definition("grok-build"));
    const own = JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args: ["--client-profile", "grok-build", "--installation", installationOf(where)], env: { DEBUG: "1" } } } });
    fs.writeFileSync(file, own);
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        const before = yield* listed(client);
        const { state } = yield* client["client connect"]({ client: "grok-build" });
        return { before, state, profiles: yield* listed(client), grant: (yield* grantOf(client, "grok-build")).grant };
      }),
    );
    expect({ ...seen, kept: fs.readFileSync(file, "utf8") === own }).toEqual({
      before: [["default", true]],
      state: "already_configured",
      profiles: [["default", true], ["grok-build", true]],
      grant: freshGrant(stdio("grok-build")),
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

  describe("while other saves run", () => {
    const work = stdio("work");
    const withoutWork = { profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default"))] };
    const closedWork = { profiles: [...withoutWork.profiles, { id: "work", desktopControl: true, disconnected: true }], grants: [...withoutWork.grants, freshGrant(work)], chosen: { "claude-code": "work" }, connected: { "claude-code": [] } };
    const storeWith = (contents: object) => {
      const file = store();
      fs.writeFileSync(file, JSON.stringify(contents));
      return file;
    };
    const access = (client: Client) =>
      Effect.gen(function* () {
        const { profiles } = yield* client["client list"]({});
        return { open: profiles.flatMap(({ id, disconnected }) => (disconnected === true ? [] : [id])), work: yield* Profiles.use(({ grant }) => grant(work)) };
      });
    const without = { open: ["default"], work: closedGrant(work) };
    const withWork = { open: ["default", "work"], work: freshGrant(work) };
    const keptAt = 2;

    const savesOf = (file: string, outcomes: ReadonlyArray<"saved" | "full">) => {
      const { rename } = promises;
      const [reached, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const seen: Array<"saved" | "full"> = [];
      const before: Array<string> = [];
      const spy = spyOn(promises, "rename").mockImplementation(async (from, to) => {
        if (to !== file) return rename(from, to);
        const outcome = outcomes[seen.length] ?? "full";
        before.push(fs.readFileSync(file, "utf8"));
        seen.push(outcome);
        if (seen.length === keptAt) {
          reached.resolve();
          await release.promise;
        }
        if (outcome === "full") throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
        return rename(from, to);
      });
      return { seen, before, reached: Effect.promise(() => reached.promise), release: Effect.sync(() => release.resolve()), restore: Effect.sync(() => spy.mockRestore()) };
    };

    const connectedBeside = (file: string, saves: ReturnType<typeof savesOf>) =>
      served(file, (client) =>
        Effect.gen(function* () {
          const connecting = yield* Effect.forkChild(Effect.result(client["client connect"]({ client: "claude-code", profile: "work" })));
          yield* saves.reached;
          const used = yield* Effect.forkChild(Profiles.use((profiles) => profiles.used("default", Option.none())), { startImmediately: true });
          yield* saves.release;
          const connect = yield* Fiber.join(connecting);
          yield* Fiber.join(used);
          return { connect: Result.match(connect, { onSuccess: ({ state }) => state, onFailure: ({ _tag }) => _tag }), ...(yield* access(client)) };
        }).pipe(Effect.ensuring(saves.restore)),
      );

    test.each([["was disconnected", closedWork], ["is new", withoutWork]])("a profile that %s stays closed after a restart when its connect finds no room, also when the save of another assistant finds some and the engine ends before the way back", async (_, stored) => {
      const file = storeWith(stored);
      const saves = savesOf(file, ["saved", "full", "saved", "full"]);
      const { answer } = await connectedBeside(file, saves);
      const restarted = (await served(file, access)).answer;
      const beforeWayBack = (await served(storeWith(JSON.parse(saves.before[3] ?? "{}")), access)).answer;
      expect({ saves: saves.seen, answer, restarted, beforeWayBack }).toEqual({ saves: ["saved", "full", "saved", "full"], answer: { connect: "StorageFull", ...without }, restarted: without, beforeWayBack: without });
    });

    test.each([["was disconnected", closedWork], ["is new", withoutWork]])("a profile that %s has its access after a restart once its connect is saved, also when the save of another assistant follows", async (_, stored) => {
      const file = storeWith(stored);
      const saves = savesOf(file, ["saved", "saved", "saved"]);
      const { answer } = await connectedBeside(file, saves);
      expect({ saves: saves.seen, answer, restarted: (await served(file, access)).answer }).toEqual({ saves: ["saved", "saved", "saved"], answer: { connect: "already_configured", ...withWork }, restarted: withWork });
    });

    test("a connect whose caller goes away while it is saved keeps its access in the engine and after a restart, also when every later save finds no room", async () => {
      const file = storeWith(closedWork);
      const saves = savesOf(file, ["saved", "saved"]);
      const { answer } = await served(file, (client) =>
        Effect.gen(function* () {
          const trial = yield* Profiles.use(({ trying }) => trying("work", "claude-code"));
          const connecting = yield* Effect.forkChild(trial((ready) => ready, () => true));
          yield* saves.reached;
          const leaving = yield* Effect.forkChild(Fiber.interrupt(connecting), { startImmediately: true });
          yield* saves.release;
          yield* Fiber.join(leaving);
          return yield* access(client);
        }).pipe(Effect.ensuring(saves.restore)),
      );
      expect({ answer, restarted: (await served(file, access)).answer }).toEqual({ answer: withWork, restarted: withWork });
    });
  });

  const connectedByHand = async (where: Root, profile?: string) => {
    const file = destinationIn(where, definition("claude-code"));
    fs.writeFileSync(file, "{}");
    const { step } = Schema.decodeUnknownSync(Schema.Struct({ step: Schema.Struct({ entry: Schema.String }) }))(await onDevice(where, (client) => client["client connect"]({ client: "claude-code", ...(profile === undefined ? {} : { profile }) })));
    const { ownmcp } = JSON.parse(step.entry).mcpServers;
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: { ...ownmcp, env: {} } } }));
    return file;
  };

  const readOnly = (profile: string): Grant => ({ ...freshGrant(stdio(profile)), selection: { kind: "allAccounts", defaultLevel: "read" } });

  const restricted = (client: Client, profile: string) =>
    Effect.flatMap(grantOf(client, profile), ({ revision }) => client["client grant"]({ grant: readOnly(profile), expectedRevision: revision, edit: noEdit }));

  const rightsAfter = (client: Client) => Effect.all({ profiles: listed(client), work: Effect.map(grantOf(client, "work"), ({ grant }) => grant) });

  const onlyWork = { profiles: [["default", true], ["work", true]], work: readOnly("work") };

  const named = (profile: string) => (text: string) => text.replace('"--client-profile","work"', `"--client-profile","${profile}"`);

  test.each<[string, (text: string) => string, unknown]>([
    ["deletes its entry", () => "{}", { state: "client_managed", profile: "work" }],
    ["writes the name of the program into its entry", named("claude-code"), { state: "client_managed", reason: "replacement", profile: "work" }],
    ["writes an unknown name into its entry", named("stray"), { state: "client_managed", reason: "replacement", profile: "work" }],
  ])("keeps a restricted assistant on the profile that the owner chose when it %s", async (_, edit, answer) => {
    const where = rootIn("client-connect-restricted");
    const file = await connectedByHand(where, "work");
    fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* restricted(client, "work");
        const again = yield* Effect.result(client["client connect"]({ client: "claude-code" }));
        return { again: Result.isFailure(again) ? again.failure : again.success, after: yield* rightsAfter(client) };
      }),
    );
    expect(seen).toEqual({ again: expect.objectContaining(answer as object), after: onlyWork });
  });

  test("keeps the profile that the owner chose once the owner put the shown entry into the file", async () => {
    const where = rootIn("client-connect-followed");
    prepareDirectory(where, definition("claude-desktop"));
    const file = destinationIn(where, definition("claude-desktop"));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* client["client connect"]({ client: "claude-desktop" });
        const shown = yield* client["client connect"]({ client: "claude-desktop", profile: "work" });
        yield* Effect.sync(() => fs.writeFileSync(file, shown.state === "client_managed" && "entry" in shown.step ? `{ "mcpServers": { ${shown.step.entry} } }` : ""));
        const again = yield* client["client connect"]({ client: "claude-desktop" });
        return { shown: shown.state, again, undone: (yield* client["client undo"]({ client: "claude-desktop" })).state };
      }),
    );
    expect({ ...seen, left: fs.existsSync(file) }).toEqual({ shown: "client_managed", again: { state: "already_configured", destination: file, profile: "work" }, undone: "client_managed", left: true });
  });

  test("keeps an assistant on a profile that was there before the owner chose it", async () => {
    const where = rootIn("client-connect-existing");
    fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: [{ id: "work", desktopControl: true }], grants: [readOnly("work")] }));
    fs.writeFileSync(await connectedByHand(where, "work"), "{}");
    const seen = await onDevice(where, (client) => Effect.all({ again: client["client connect"]({ client: "claude-code" }), after: rightsAfter(client) }));
    expect(seen).toEqual({ again: expect.objectContaining({ state: "client_managed", profile: "work" }), after: onlyWork });
  });

  test("gives the profile that the owner chose to a second program that reads the same file, also after an undo", async () => {
    const where = rootIn("client-connect-second");
    prepareDirectory(where, definition("codex-cli"));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* client["client connect"]({ client: "codex-cli", profile: "work" });
        yield* restricted(client, "work");
        yield* client["client undo"]({ client: "codex-cli" });
        yield* Effect.sync(() => fs.rmSync(destinationIn(where, definition("codex-cli")), { force: true }));
        const second = yield* client["client connect"]({ client: "codex-desktop" });
        return { second, after: yield* rightsAfter(client) };
      }),
    );
    expect(seen).toEqual({ second: expect.objectContaining({ profile: "work" }), after: onlyWork });
    expect(fs.readFileSync(destinationIn(where, definition("codex-cli")), "utf8")).toContain('"work"');
  });

  test("changes neither the profiles nor the chosen one when a connect fails", async () => {
    const where = rootIn("client-connect-failed");
    const file = destinationIn(where, definition("grok-build"));
    prepareDirectory(where, definition("grok-build"));
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: { command: "/usr/bin/other", args: ["serve"] } } }));
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(client["client connect"]({ client: "grok-build", profile: "other" }));
        yield* Effect.sync(() => fs.writeFileSync(file, "{}"));
        const next = yield* client["client connect"]({ client: "grok-build" });
        return { failed: failed._tag, next: [next.state, "profile" in next], profiles: yield* listed(client) };
      }),
    );
    expect(seen).toEqual({ failed: "NameInUse", next: ["client_managed", false], profiles: [["default", true], ["grok-build", true]] });
  });

  test.each([
    ["a new profile", "other"],
    ["the profile of the program", undefined],
  ])("changes neither the profiles nor the chosen one when OwnMCP fails its own test for %s", async (_, profile) => {
    const where = rootIn("client-connect-own-side");
    prepareDirectory(where, definition("codex-cli"));
    fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: ["default", "work"].map((id) => ({ id, desktopControl: true })), chosen: { "codex-cli": "work" } }));
    let answers = false;
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const failed = yield* Effect.flip(client["client connect"]({ client: "codex-cli", ...(profile === undefined ? {} : { profile }) }));
          const profiles = yield* listed(client);
          answers = true;
          return { failed: failed._tag, profiles, next: yield* client["client connect"]({ client: "codex-cli" }) };
        }),
      undefined,
      { answers: () => Effect.sync(() => answers) },
    );
    expect(seen).toEqual({ failed: "InstalledCommandFailed", profiles: [["default", true], ["work", true]], next: expect.objectContaining({ state: "applied", profile: "work" }) });
  });

  const disconnectedOn = (where: Root) =>
    fs.writeFileSync(
      path.join(where.data, "profiles.json"),
      JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, disconnected: true }], grants: [readOnly("work")], chosen: { "claude-code": "work" }, connected: { "claude-code": [] } }),
    );

  test.each<readonly [string, string, Options, "InstalledCommandFailed" | "unresolved" | "NameInUse"]>([
    ["whose own test fails", "none", { answers: () => Effect.succeed(false) }, "InstalledCommandFailed"],
    ["whose program breaks the settings", "breaks", {}, "unresolved"],
    ["whose name is taken meanwhile", "taken", {}, "NameInUse"],
  ])("a connect %s leaves the access of a disconnected assistant ended, and the next one gives it back with its rights", async (_, fault, options, expected) => {
    const where = rootIn("client-connect-ended");
    const file = destinationIn(where, definition("claude-code"));
    const settings = '{"mcpServers":{"other":{"command":"x"}}}';
    fs.writeFileSync(file, settings);
    installVendor(where, "claude-code", { fault });
    disconnectedOn(where);
    const failing = await onDevice(where, (client) => Effect.all([Effect.result(client["client connect"]({ client: "claude-code" })), endedIn(client)]), undefined, options);
    fs.writeFileSync(file, settings);
    installVendor(where, "claude-code");
    const next = await onDevice(where, (client) => Effect.all({ again: connectsAs(client, "claude-code"), ended: endedIn(client), work: Effect.map(grantOf(client, "work"), ({ grant }) => grant) }));
    const [outcome, ended] = failing;
    expect({ outcome: Result.isFailure(outcome) ? outcome.failure._tag : outcome.success.state, ended, next }).toEqual({
      outcome: expected,
      ended: ["work"],
      next: { again: expect.objectContaining({ state: "applied", profile: "work" }), ended: [], work: readOnly("work") },
    });
  });

  type Racing = { readonly closed?: boolean; readonly at?: "build" | "own test"; readonly passes?: boolean; readonly behind?: boolean; readonly older?: boolean; readonly ending?: "grok-build" };

  const racing: ReadonlyArray<readonly [string, Racing]> = [
    ["that has not opened its profile yet", {}],
    ["that has not opened its closed profile yet", { closed: true }],
    ["that has not opened its profile yet and whose own test would fail", { passes: false }],
    ["that waits for its own test", { at: "own test" }],
    ["whose own test fails because of it", { at: "own test", passes: false }],
    ["that waits for its own test to replace an older entry", { at: "own test", older: true }],
    ["that waits for its own test on a closed profile", { at: "own test", closed: true }],
    ["that waits for another connect", { behind: true }],
    ["whose profile the other assistant on it loses", { ending: "grok-build" }],
  ];

  const programs = ["codex-cli", "claude-code"] as const;

  const textIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);

  const olderIn = (where: Root, id: "claude-code" | "codex-cli", profile = "work") => {
    const { command } = where;
    const args = ["--client-profile", profile, "--installation", "abcdefghijklmnopqrstuvwxyz"];
    return id === "claude-code" ? JSON.stringify({ mcpServers: { other: { command: "x" }, ownmcp: { type: "stdio", command, args, env: {} } } }) : `[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  };

  const connectedStore = (where: Root, id: string) => fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: ["default", "work"].map((each) => ({ id: each, desktopControl: true })), chosen: { [id]: "work" }, connected: { [id]: ["work"] } }));

  test.each(programs.flatMap((id) => racing.map(([name, each]) => [name, id, each] as const)))("an undo wins over a connect %s: %s", async (_, id, { closed = false, at = "build", passes = true, behind = false, older = false, ending }) => {
    const where = rootIn("client-connect-raced");
    for (const each of [id, "grok-build"] as const) prepareDirectory(where, definition(each));
    const file = destinationIn(where, definition(id));
    const settings = older ? olderIn(where, id) : id === "claude-code" ? '{"mcpServers":{"other":{"command":"x"}}}' : undefined;
    if (settings !== undefined) {
      fs.writeFileSync(file, settings);
      installVendor(where, id);
    }
    fs.writeFileSync(
      path.join(where.data, "profiles.json"),
      JSON.stringify({
        profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, ...(closed ? { disconnected: true } : {}) }],
        chosen: { [id]: "work", ...(ending === undefined ? {} : { [ending]: "work" }) },
        connected: { [id]: closed ? [] : ["work"], ...(ending === undefined ? {} : { [ending]: ["work"] }) },
      }),
    );
    const [arrived, go] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    let ownTest = passes;
    let builds = 0;
    const held = (point: "build" | "own test") => (point === at ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void);
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const first = behind ? yield* Effect.forkChild(connectsAs(client, "grok-build")) : undefined;
          if (behind) yield* Deferred.await(arrived);
          const connecting = yield* Effect.forkChild(Effect.map(Effect.result(connectsAs(client, id)), (outcome) => ({ outcome, text: textIn(file) })));
          yield* Deferred.await(arrived);
          yield* Effect.sleep(behind ? 50 : 0);
          yield* client["client undo"]({ client: ending ?? id, others: true });
          yield* Deferred.succeed(go, undefined);
          if (first !== undefined) yield* Fiber.join(first);
          const { outcome, text } = yield* Fiber.join(connecting);
          const after = { ended: yield* endedIn(client), texts: [text, textIn(file)], builds };
          ownTest = true;
          const next = yield* client["client connect"]({ client: id, others: true });
          return { outcome: Result.isFailure(outcome) ? outcome.failure._tag : outcome.success.state, after, next: next.state, ended: yield* endedIn(client) };
        }),
      undefined,
      { qualifies: () => Effect.suspend(() => ((builds += 1), Effect.as(held("build"), true))), answers: () => Effect.map(held("own test"), () => ownTest) },
    );
    expect(seen).toEqual({ outcome: "ConnectionEnded", after: { ended: ["work"], texts: [settings, settings], builds: 1 }, next: "applied", ended: [] });
  });

  test.each([
    ["the entry", "none", ["other"], undefined],
    ["the entry, and names another one that the program lost", "loses", [], ["mcpServers.other"]],
  ])("a waiting connect answers only once the undo has removed %s", async (_, fault, left, changed) => {
    const where = rootIn("client-connect-behind-undo");
    prepareDirectory(where, definition("grok-build"));
    const file = destinationIn(where, definition("claude-code"));
    fs.writeFileSync(file, olderIn(where, "claude-code"));
    installVendor(where, "claude-code", { fault });
    connectedStore(where, "claude-code");
    const [building, build, removing, remove] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(connectsAs(client, "grok-build"));
          yield* Deferred.await(building);
          let answered = false;
          const connecting = yield* Effect.forkChild(Effect.map(Effect.result(connectsAs(client, "claude-code")), (outcome) => ((answered = true), { outcome, text: textIn(file) })));
          yield* Effect.sleep(50);
          const undoing = yield* Effect.forkChild(client["client undo"]({ client: "claude-code" }));
          yield* Deferred.await(removing);
          yield* Deferred.succeed(build, undefined);
          yield* Fiber.join(first);
          yield* Effect.sleep(50);
          const early = answered;
          yield* Deferred.succeed(remove, undefined);
          const { outcome, text } = yield* Fiber.join(connecting);
          const undone = yield* Fiber.join(undoing);
          return { early, outcome: Result.isFailure(outcome) ? outcome.failure._tag : outcome.success.state, undone: [undone.state, "changed" in undone ? undone.changed : undefined], kept: text === textIn(file), ended: yield* endedIn(client) };
        }),
      undefined,
      {
        qualifies: ({ id }) => Effect.as(id === "grok-build" ? Effect.andThen(Deferred.succeed(building, undefined), Deferred.await(build)) : Effect.void, true),
        reached: (point) => (point === "undo:asked" ? Effect.andThen(Deferred.succeed(removing, undefined), Deferred.await(remove)) : Effect.void),
      },
    );
    const entries = Object.keys(JSON.parse(textIn(file) ?? "").mcpServers);
    expect({ seen, entries }).toEqual({ seen: { early: false, outcome: "ConnectionEnded", undone: ["removed", changed], kept: true, ended: ["work"] }, entries: left });
  });

  test.each(programs)("%s: a connect while an undo waits for a running call writes a new entry, and the undo answers after the call and leaves it", async (id) => {
    const where = rootIn("client-connect-during-wait");
    prepareDirectory(where, definition(id));
    const file = destinationIn(where, definition(id));
    if (id === "claude-code") {
      fs.writeFileSync(file, "{}");
      installVendor(where, id);
    }
    const seen = await onDevice(where, (client) =>
      Effect.gen(function* () {
        yield* connectsAs(client, id, "work");
        const { connectionOf } = yield* Profiles;
        const before = yield* connectionOf("work");
        const [begun, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* Effect.forkChild(before.during("refused")(Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release))));
        yield* Deferred.await(begun);
        let answered = false;
        const undoing = yield* Effect.forkChild(Effect.tap(client["client undo"]({ client: id }), () => Effect.sync(() => (answered = true))));
        while ((yield* endedIn(client)).length === 0) yield* Effect.sleep(5);
        const again = yield* connectsAs(client, id);
        yield* Effect.sleep(20);
        const early = answered;
        yield* Deferred.succeed(release, undefined);
        const undone = yield* Fiber.join(undoing);
        return { again: again.state, early, undone: undone.state, ended: yield* endedIn(client), open: (yield* connectionOf("work")).open(), former: before.open() };
      }),
    );
    expect({ ...seen, entry: textIn(file)?.includes(installationOf(where)) }).toEqual({ again: "applied", early: false, undone: "removed", ended: [], open: true, former: false, entry: true });
  });

  test.each(programs)("%s: a connect that comes while an undo takes the entry out waits for it and writes a new one", async (id) => {
    const where = rootIn("client-connect-during-removal");
    prepareDirectory(where, definition(id));
    const file = destinationIn(where, definition(id));
    if (id === "claude-code") {
      fs.writeFileSync(file, "{}");
      installVendor(where, id);
    }
    const [arrived, go] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          yield* connectsAs(client, id, "work");
          const undoing = yield* Effect.forkChild(client["client undo"]({ client: id }));
          yield* Deferred.await(arrived);
          const connecting = yield* Effect.forkChild(connectsAs(client, id));
          yield* Effect.sleep(50);
          yield* Deferred.succeed(go, undefined);
          return { undone: (yield* Fiber.join(undoing)).state, again: (yield* Fiber.join(connecting)).state, ended: yield* endedIn(client) };
        }),
      undefined,
      { reached: (point) => (point === (id === "claude-code" ? "undo:asked" : "undo:intent") ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void) },
    );
    expect({ ...seen, entry: textIn(file)?.includes(installationOf(where)) }).toEqual({ undone: "removed", again: "applied", ended: [], entry: true });
  });

  test.each([
    ["the entry it wrote", "none", "{}", { state: "applied" }, ["ownmcp"]],
    ["the entry it wrote in place of an older one", "none", '{"mcpServers":{"ownmcp":OLDER}}', { state: "applied" }, ["ownmcp"]],
    ["the step when only the older entry is gone", "adds nothing", '{"mcpServers":{"ownmcp":OLDER}}', { state: "client_managed", reason: "existing_file" }, []],
    ["the other entries that the program lost", "loses", '{"mcpServers":{"other":{"command":"x"},"ownmcp":OLDER}}', { state: "client_managed", changed: ["mcpServers.other"] }, []],
  ])("a connect whose assistant is disconnected while the program writes names %s, and the access stays ended", async (_, fault, text, answer, entries) => {
    const where = rootIn("client-connect-late-end");
    const file = destinationIn(where, definition("claude-code"));
    fs.writeFileSync(file, text.replace("OLDER", JSON.stringify({ type: "stdio", command: where.command, args: ["--client-profile", "claude-code", "--installation", "abcdefghijklmnopqrstuvwxyz"], env: {} })));
    installVendor(where, "claude-code", { fault });
    const [arrived, go] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const connecting = yield* Effect.forkChild(connectsAs(client, "claude-code"));
          yield* Deferred.await(arrived);
          yield* client["client undo"]({ client: "claude-code" });
          yield* Deferred.succeed(go, undefined);
          return { answer: yield* Fiber.join(connecting), ended: yield* endedIn(client) };
        }),
      undefined,
      { reached: (point) => (point === "connect:asked" ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void) },
    );
    expect({ ...seen, entries: Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers) }).toEqual({ answer: expect.objectContaining({ ...answer, withoutAccess: "claude-code" }), ended: ["claude-code"], entries });
  });

  test("starts no program and no own test before the caller agrees to give another assistant its access back", async () => {
    const where = rootIn("client-connect-asks");
    prepareDirectory(where, definition("claude-code"));
    fs.writeFileSync(destinationIn(where, definition("claude-code")), '{"mcpServers":{}}');
    installVendor(where, "claude-code");
    disconnectedOn(where);
    prepareDirectory(where, definition("grok-build"));
    fs.writeFileSync(destinationIn(where, definition("grok-build")), JSON.stringify({ mcpServers: { ownmcp: { command: where.command, args: ["--client-profile", "work", "--installation", installationOf(where)] } } }));
    const started: Array<string> = [];
    const noted = <A>(name: string, answer: A) => () => Effect.sync(() => (started.push(name), answer));
    const seen = await onDevice(where, (client) => Effect.all({ refused: Effect.flip(connectsAs(client, "claude-code")), ended: endedIn(client) }), undefined, { answers: noted("own test", true), qualifies: noted("build", true) });
    expect({ refused: seen.refused, ended: seen.ended, started, calls: fs.existsSync(vendorCalls(where)) }).toEqual({ refused: expect.objectContaining({ paths: ["/others"] }), ended: ["work"], started: [], calls: false });
  });

  test.each(["connect", "undo"] as const)("finishes the write, the comparison and the receipt of a %s whose caller goes away", async (kind) => {
    const where = rootIn("client-connect-away");
    const file = destinationIn(where, definition("claude-code"));
    fs.writeFileSync(file, '{"mcpServers":{"other":{"command":"x"}}}');
    installVendor(where, "claude-code");
    const arrived = Deferred.makeUnsafe<void>();
    const go = Deferred.makeUnsafe<void>();
    const reached = (point: Point) => (point === `${kind}:asked` ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void);
    const seen = await onDevice(
      where,
      (client) =>
        Effect.gen(function* () {
          const seen = (result: { readonly state: string }) => ({ again: result.state, receipt: "receipt" in result });
          const ask = kind === "connect" ? Effect.map(client["client connect"]({ client: "claude-code" }), seen) : Effect.map(client["client undo"]({ client: "claude-code" }), seen);
          const busy = { again: "entry_left", receipt: false };
          if (kind === "undo") yield* client["client connect"]({ client: "claude-code" });
          const caller = yield* Effect.forkChild(ask);
          yield* Deferred.await(arrived);
          yield* Fiber.interrupt(caller);
          yield* Deferred.succeed(go, undefined);
          const answer = Effect.catch(ask, (error) => (error._tag === "ClientRegistrationBusy" ? Effect.succeed(busy) : Effect.fail(error)));
          return yield* Effect.repeat(answer, { until: ({ again }) => again !== busy.again, schedule: Schedule.spaced("50 millis") });
        }),
      undefined,
      { reached },
    );
    expect({ ...seen, entries: Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers) }).toEqual(kind === "connect" ? { again: "already_registered", receipt: true, entries: ["other", "ownmcp"] } : { again: "removed", receipt: true, entries: ["other"] });
  });

  test("keeps the rights of stored profiles that name no chosen one", async () => {
    const where = rootIn("client-connect-stored");
    fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: [{ id: "claude-code", desktopControl: true }], grants: [readOnly("claude-code")] }));
    const seen = await onDevice(where, (client) => Effect.andThen(client["client connect"]({ client: "claude-code" }), grantOf(client, "claude-code")));
    expect(seen.grant).toEqual(readOnly("claude-code"));
  });

  test("says at each end of a connect whether its profile has no access", async () => {
    const where = rootIn("client-connect-access");
    prepareDirectory(where, definition("codex-cli"));
    prepareDirectory(where, definition("grok-build"));
    fs.writeFileSync(destinationIn(where, definition("grok-build")), '{ "mcpServers": {} }\n');
    const none = { ...closedGrant(stdio("work")), selection: { kind: "allAccounts", defaultLevel: "none" } } as const;
    const ends = (grant: Grant) => {
      fs.writeFileSync(path.join(where.data, "profiles.json"), JSON.stringify({ profiles: [{ id: "work", desktopControl: true }], grants: [grant] }));
      return onDevice(where, (client) =>
        Effect.forEach(["codex-cli", "grok-build"] as const, (id) => Effect.map(client["client connect"]({ client: id, profile: "work" }), (result) => [result.state, "withoutAccess" in result ? result.withoutAccess : undefined])),
      );
    };
    const seen = {
      open: await ends(freshGrant(stdio("work"))),
      closed: await ends(none),
      one: await ends({ ...none, entries: [{ kind: "account", account: "a1", integration: "site", level: "read", exceptions: [] }] }),
    };
    expect(seen).toEqual({
      open: [
        ["applied", undefined],
        ["client_managed", undefined],
      ],
      closed: [
        ["already_registered", "work"],
        ["client_managed", "work"],
      ],
      one: [
        ["already_registered", undefined],
        ["client_managed", undefined],
      ],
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
