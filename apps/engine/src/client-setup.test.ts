import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { launchOf, type LocalClient } from "@ownmcp.dev/actions/clients";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { Effect, Layer, Option, Result, type Scope } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { layerNoPlatform, mirrorIn } from "../test/admission-seams.ts";
import { configuratorIn, definition, destinationIn, installVendor, type Options, prepareDirectory, type Root, rootIn, vendorCalls } from "../test/configurator-fixture.ts";
import { scratch } from "../test/harness.ts";
import { keyFile } from "../test/mirror-start.ts";
import { type FixtureOptions, platformAt, seedAccounts } from "../test/platform-engine.ts";
import { AccountRegistry, Installed, unreadRegistry } from "./accounts.ts";
import { layerActionsFor } from "./actions.ts";
import { ClientConfigurator } from "./clients/configurator.ts";
import { entryText } from "./clients/document.ts";
import { freshInstallation, installationFile } from "./clients/installation.ts";
import { Mirror } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { type ActionCaller, actingAs, layerProfiles, owner } from "./profiles.ts";

type Known = Installed["known"];

const registered = (states: { readonly [account: string]: AccountState }): Known =>
  Effect.succeed(Object.entries(states).map(([account, state], at) => ({ account, integration: "site", number: at + 1, placement: "device", state })));

const secret = "sk-neighbour-0452";

type Setup = { readonly where?: Root; readonly known?: Known; readonly mirror?: Mirror["Service"]; readonly caller?: ActionCaller; readonly profiles?: ReadonlyArray<object>; readonly options?: Options };

const served = <A, E>(program: (client: Client) => Effect.Effect<A, E, Scope.Scope>, { where, known = registered({}), mirror, caller = owner, profiles = [{ id: "default", desktopControl: true }], options = { qualifies: () => Effect.die(new Error("The read asks for no build.")) } }: Setup) =>
  Effect.gen(function* () {
    const file = path.join(scratch("setup-profiles"), "profiles.json");
    fs.writeFileSync(file, JSON.stringify({ profiles }));
    const configurator = where === undefined ? Effect.fail<CatalogError>({ _tag: "StoreRefused" }) : Effect.succeed(yield* Effect.orDie(configuratorIn(where, options)));
    return yield* Effect.scoped(Effect.flatMap(connected, program)).pipe(
      Effect.provide(layerActionsFor(caller).pipe(Layer.provideMerge(Layer.merge(layerProfiles(file).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform)))),
      Effect.provideService(ClientConfigurator, configurator),
      Effect.provideService(Installed, { known, ever: known, integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] }),
      (served) => (mirror === undefined ? served : Effect.provideService(served, Mirror, mirror)),
    );
  });

const setupOf = (setup: Setup) => Effect.runPromise(Effect.scoped(served((client) => Effect.result(client["client setup"]({})), setup)));

const written = (where: Root, client: LocalClient, text: string) => {
  prepareDirectory(where, client);
  fs.writeFileSync(destinationIn(where, client), text);
};

const storesAt = (root: string, options: FixtureOptions = {}) => {
  const fixture = platformAt(root, options);
  return { fixture, started: Effect.map(Layer.build(fixture.platform), mirrorIn) };
};

describe("client setup", () => {
  test("names per program the state of its entry and per account its sign-in and the last opening of its store, with no key asked for, no operation written and no byte of another entry", async () => {
    const where = rootIn("setup");
    await setupOf({ where });
    const id = fs.readFileSync(installationFile(where.data), "utf8").trim();
    const [claude, codex, grok] = [definition("claude-code"), definition("codex-cli"), definition("grok-terminal")];
    const entryOf = (client: LocalClient, installation: string) => client.entries.stdio(launchOf(where.command, "default", installation));
    written(where, claude, JSON.stringify({ mcpServers: { other: { command: "other", env: { TOKEN: secret } }, ownmcp: entryOf(claude, id) } }));
    written(where, codex, `[mcp_servers.other.env]\nTOKEN = "${secret}"\n\n${entryText(codex.format, entryOf(codex, freshInstallation()))}`);
    written(where, grok, "{");
    const root = scratch("setup-stores");
    await seedAccounts(root, ["a", "b", "c", "d", "e", "f"]);
    fs.rmSync(keyFile(root, { purpose: "mirror", account: "c", generation: "g1" }));
    const damaged = mirrorLayout(root).fileOf("f", "g1");
    fs.writeFileSync(damaged, fs.readFileSync(damaged).fill(0x55, 512, 4096));
    const { fixture, started } = storesAt(root, { unavailable: (ref) => ref.purpose === "mirror" && ref.account === "b" });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const mirror = yield* started;
          if (mirror._tag !== "Started") return yield* Effect.die(new Error(`The mirror is ${mirror._tag}.`));
          for (const account of ["a", "b", "c", "e", "f"]) yield* Effect.exit(mirror.handles.borrow(account, () => Effect.void));
          const asked = fixture.keyLookups();
          const answer = yield* served((client) => client["client setup"]({}), {
            where,
            known: registered({ a: "active", b: "active", c: "active", d: "active", e: "signedOut", f: "active" }),
            mirror: { current: Effect.succeed(mirror), opened: Effect.void, ensure: Effect.die(new Error("The read starts no store.")) },
          });
          return { answer, asked: fixture.keyLookups() - asked };
        }),
      ),
    );
    expect({ ...seen, answer: { ...seen.answer, clients: seen.answer.clients.map(({ client, registration }) => [client, registration.state]) } }).toEqual({
      answer: {
        clients: [
          ["claude-desktop", "absent"],
          ["claude-code", "valid"],
          ["grok-build", "absent"],
          ["codex-cli", "other_installation"],
          ["codex-desktop", "other_installation"],
          ["antigravity-cli", "absent"],
          ["antigravity-desktop", "absent"],
          ["grok-terminal", "unknown"],
        ],
        accounts: [
          { account: "a", session: "unknown", store: "ready" },
          { account: "b", session: "unknown", store: "locked" },
          { account: "c", session: "unknown", store: "key_missing" },
          { account: "d", session: "unknown", store: "unknown" },
          { account: "e", session: "signed_out", store: "ready" },
          { account: "f", session: "unknown", store: "unreadable" },
        ],
        relay: "not_configured",
      },
      asked: 0,
    });
    expect(JSON.stringify(seen)).not.toContain(secret);
  });

  test("counts the accounts that still hold deleted text, and says nothing when none does", async () => {
    const root = scratch("setup-rest");
    await seedAccounts(root, ["a", "b", "c"]);
    const { started } = storesAt(root);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const mirror = yield* started;
          if (mirror._tag !== "Started") return yield* Effect.die(new Error(`The mirror is ${mirror._tag}.`));
          const leftIn = (...left: ReadonlyArray<string>) =>
            served((client) => client["client setup"]({}), {
              known: registered({ a: "active", b: "active", c: "signedOut" }),
              mirror: { current: Effect.succeed({ ...mirror, handles: { ...mirror.handles, keepsDeletedText: (account: string) => left.includes(account) } }), opened: Effect.void, ensure: Effect.die(new Error("The read starts no store.")) },
            });
          return [yield* leftIn(), yield* leftIn("b"), yield* leftIn("a", "c", "gone")];
        }),
      ),
    );
    expect(seen.map((setup) => ("deletedTextLeft" in setup ? setup.deletedTextLeft : "nothing"))).toEqual(["nothing", 1, 2]);
  });

  test("a right entry of Grok Build needs a version after the last one that cannot use it, until an account has answered its profile", async () => {
    const where = rootIn("setup-grok");
    await setupOf({ where });
    const id = fs.readFileSync(installationFile(where.data), "utf8").trim();
    const grok = definition("grok-terminal");
    written(where, grok, entryText(grok.format, grok.entries.stdio(launchOf(where.command, "work", id))));
    const stateWith = async (profile: object) =>
      Result.map(await setupOf({ where, profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, ...profile }] }), ({ clients }) => clients.find(({ client }) => client === grok.id)?.registration);
    expect({ used: await stateWith({ usedAt: "2026-12-23T20:00:00.000Z" }), answered: await stateWith({ answeredAt: "2026-12-23T20:00:00.000Z" }) }).toEqual({
      used: Result.succeed({ state: "needs_version_after", build: "2.0.25", profile: "work" }),
      answered: Result.succeed({ state: "valid", profile: "work" }),
    });
  });

  test("an entry that stayed in the settings of a disconnected assistant still reads as the entry of its profile", async () => {
    const where = rootIn("setup-disconnected");
    await setupOf({ where });
    const id = fs.readFileSync(installationFile(where.data), "utf8").trim();
    const codex = definition("codex-cli");
    written(where, codex, entryText(codex.format, codex.entries.stdio(launchOf(where.command, "work", id))));
    const setup = await setupOf({ where, profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, disconnected: true }] });
    expect(Result.map(setup, ({ clients }) => clients.find(({ client }) => client === codex.id)?.registration)).toEqual(Result.succeed({ state: "valid", profile: "work" }));
  });

  test.each([
    ["claude-code", '{"mcpServers":{"other":{"command":"x"}}}'],
    ["codex-cli", '[mcp_servers.other]\ncommand = "x"\n'],
  ] as const)("the entry that the program of %s wrote reads as valid, and as absent after its undo", async (id, settings) => {
    const where = rootIn("setup-program");
    written(where, definition(id), settings);
    installVendor(where, id);
    const seen = await Effect.runPromise(
      Effect.scoped(
        served(
          (client) => {
            const registration = Effect.map(client["client setup"]({}), ({ clients }) => clients.find((one) => one.client === id)?.registration);
            return Effect.gen(function* () {
              const { state } = yield* client["client connect"]({ client: id });
              const asked = fs.existsSync(vendorCalls(where));
              const connected = yield* registration;
              yield* client["client undo"]({ client: id });
              return { state, asked, connected, undone: yield* registration };
            });
          },
          { where, options: {} },
        ),
      ),
    );
    expect(seen).toEqual({ state: "applied", asked: true, connected: { state: "valid", profile: id }, undone: { state: "absent" } });
  });

  test("answers without accounts while their register fails or never answers, and with unknown entries where no configurator runs", async () => {
    const where = rootIn("setup-register");
    const shown = async (setup: Setup) => Result.map(await setupOf(setup), ({ clients, accounts }) => ({ states: [...new Set(clients.map(({ registration }) => registration.state))], accounts }));
    expect({
      failed: await shown({ where, known: Effect.fail({ _tag: "StoreRefused" }) }),
      silent: await shown({ where, known: Effect.never }),
      empty: await shown({ where }),
      without: await shown({ known: registered({ a: "disconnected" }) }),
    }).toEqual({
      failed: Result.succeed({ states: ["absent"], accounts: undefined }),
      silent: Result.succeed({ states: ["absent"], accounts: undefined }),
      empty: Result.succeed({ states: ["absent"], accounts: [] }),
      without: Result.succeed({ states: ["unknown"], accounts: [{ account: "a", session: "unknown", store: "unknown" }] }),
    });
  });

  test("names the reason for every account when the key of the store register is refused or gone, and none before the first store", async () => {
    const storeIn = (root: string, options: FixtureOptions = {}) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const mirror = yield* Effect.provideService(storesAt(root, options).started, AccountRegistry, { ...unreadRegistry, known: Effect.succeed([]) });
            const answer = yield* served((client) => client["client setup"]({}), { known: registered({ a: "active" }), mirror: { current: Effect.succeed(mirror), opened: Effect.never, ensure: Effect.die(new Error("The read starts no store.")) } });
            return [mirror._tag, answer.accounts?.[0]?.store];
          }),
        ),
      );
    const root = scratch("setup-register-key");
    const before = await storeIn(scratch("setup-no-store"));
    await seedAccounts(root, ["a"]);
    const refused = await storeIn(root, { unavailable: (ref) => ref.account === "fence" });
    fs.rmSync(keyFile(root, { purpose: "journal", account: "fence", generation: "0" }));
    expect({ before, refused, gone: await storeIn(root) }).toEqual({ before: ["Absent", "unknown"], refused: ["Unavailable", "locked"], gone: ["Unavailable", "key_missing"] });
  });

  test("answers the owner alone", async () => {
    expect(await setupOf({ caller: actingAs("default") })).toEqual(Result.fail({ _tag: "GrantDenied" }));
  });
});
