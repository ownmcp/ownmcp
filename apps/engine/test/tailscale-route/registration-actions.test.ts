import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type LocalClient, localClients } from "@ownmcp.dev/actions/clients";
import { Effect, Schema } from "effect";
import { registrationsFile, registrationsMarker } from "../../src/mirror-layout.ts";
import { closedGrant, freshGrant, stdio, tailscale } from "../../src/profiles.ts";
import { commandsIn, guides } from "../guides.ts";
import { scratch } from "../harness.ts";
import { childEnvironment, childTarget, cliChild, enrolmentOf, mcpAt, platformAt, runDaemon, scriptedLease, sourceWith } from "../platform-engine.ts";
import { closeRoutes, onEnd, registrations } from "./harness.ts";
import { binding, issuerAt, nameOf } from "./issuer.ts";

afterEach(closeRoutes);

type Store = Awaited<ReturnType<typeof issuerAt>>;

const Answered = Schema.Struct({ error: Schema.optionalKey(Schema.Struct({ _tag: Schema.String, paths: Schema.optionalKey(Schema.Array(Schema.String)) })) });

const noStore = async () => undefined;

const signedIn = async (store: Store) => {
  const { issuer, run, register, exchange, later } = store;
  await run(Effect.andThen(issuer.provisioned, issuer.bind(binding)));
  for (const name of ["A", "B"] as const) {
    await run(register(name));
    later(60_000);
    await run(issuer.start(exchange(name)));
  }
};

const engineAt = async (prepared: (store: Store, root: string) => Promise<unknown> = noStore) => {
  const [root, home] = [scratch("registration-actions"), scratch("registration-home")];
  const profiles = path.join(root, "profiles.json");
  fs.writeFileSync(profiles, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default"))] }));
  const store = await issuerAt(root);
  await prepared(store, root);
  await store.stop();
  const { lease } = scriptedLease(() => Effect.die(new Error("No test here reaches a site.")));
  const target = childTarget(home);
  const { place, keyCreations } = platformAt(root);
  const daemon = runDaemon(place, target, undefined, enrolmentOf(sourceWith([]), lease));
  onEnd(async () => void (await daemon.stop()));
  await daemon.announced;
  const cli = async (command: string, ...flags: ReadonlyArray<string>) => (await cliChild(childEnvironment(home), [...command.split(" "), ...flags])).output;
  const cliWith = async (command: string, input: object) => (await cliChild(childEnvironment(home), [...command.split(" "), "--input", "-"], JSON.stringify(input))).output;
  const refusal = (output: unknown) => {
    const { error } = Schema.decodeUnknownSync(Answered)(output);
    return error === undefined ? "answered" : [error._tag, ...(error.paths ?? [])];
  };
  const localList = async () => {
    const client = await mcpAt(target, "default");
    const { result } = await client.called("ownmcp_client_list", {});
    client.close();
    return result?.structuredContent;
  };
  return { root, profiles, localList, keyCreations, logs: daemon.logs, cli, cliWith, refusal };
};

const { A, B } = registrations;

const principal = tailscale(A);

const entryOf = (name: "A" | "B", registeredAt: string, signedIn?: { readonly signedInAt: string; readonly endsAt: string }) => ({ ...registrations[name], name: nameOf(name), registeredAt, ...signedIn, desktopControl: false });

const [first, second] = [
  entryOf("A", "2026-12-27T10:00:00.000Z", { signedInAt: "2026-12-27T10:01:00.000Z", endsAt: "2027-01-26T10:01:00.000Z" }),
  entryOf("B", "2026-12-27T10:01:00.000Z", { signedInAt: "2026-12-27T10:02:00.000Z", endsAt: "2027-01-26T10:02:00.000Z" }),
];

const profile = { id: "default", desktopControl: true };

const usedProfile = { ...profile, label: "test", usedAt: expect.any(String) };

const Access = Schema.Struct({ revision: Schema.String });

const revisionIn = (output: unknown) => Schema.decodeUnknownSync(Access)(output).revision;

const levelled = (level: "read" | "readWrite", of = principal) => ({ ...freshGrant(of), selection: { kind: "allAccounts", defaultLevel: level } });

const edit = { accepted: [], removed: [] };

describe("client list", () => {
  test("gives the owner every registration beside the profiles, with the times that are known, and a local assistant none of them", async () => {
    const { cli, localList } = await engineAt(async (store) => {
      const { issuer, run, later } = store;
      await signedIn(store);
      later(60_000);
      await run(issuer.note(A, "used"));
      later(60_000);
      await run(issuer.note(A, "answered"));
      await run(issuer.close(B));
    });
    expect({ owner: await cli("client list"), local: await localList() }).toEqual({
      owner: {
        profiles: [profile],
        registrations: [{ ...first, usedAt: "2026-12-27T10:03:00.000Z", answeredAt: "2026-12-27T10:04:00.000Z" }, entryOf("B", "2026-12-27T10:01:00.000Z")],
      },
      local: { profiles: [usedProfile], registrations: [] },
    });
  });

  test("marks a registration that a changed owner closed, which takes no change and can be removed", async () => {
    const { cli, cliWith, refusal } = await engineAt(async (store) => {
      await signedIn(store);
      await store.bind({ ...binding, node: "secret-other-node" });
    });
    const listed = await cli("client list");
    const refused = [
      refusal(await cliWith("client access", { principal })),
      refusal(await cliWith("client grant", { grant: levelled("read"), expectedRevision: "r", edit })),
      refusal(await cli("client group", "--registration", A.clientId, "--desktopControl", "false")),
    ];
    const closed = { ...entryOf("A", first.registeredAt), disconnected: true };
    expect({ listed, refused, removed: await cli("client remove", "--registration", A.clientId) }).toEqual({
      listed: { profiles: [profile], registrations: [closed, { ...entryOf("B", second.registeredAt), disconnected: true }] },
      refused: [["InputInvalid", "/principal"], ["InputInvalid", "/grant/principal"], ["InputInvalid", "/registration"]],
      removed: closed,
    });
  });

  test("leaves the registrations out while their store cannot be read and says why, and a local assistant still gets an empty list", async () => {
    const { cli, cliWith, refusal, localList } = await engineAt(async (store, root) => {
      await signedIn(store);
      await store.stop();
      fs.rmSync(registrationsFile(root));
    });
    expect({
      local: await localList(),
      owner: await cli("client list"),
      profilesOnly: await cli("client list", "--profilesOnly", "true"),
      writes: await cli("activity writes"),
      access: refusal(await cliWith("client access", { principal })),
      group: refusal(await cli("client group", "--registration", A.clientId, "--desktopControl", "false")),
      remove: refusal(await cli("client remove", "--registration", A.clientId)),
    }).toEqual({ local: { profiles: [usedProfile], registrations: [] }, owner: { profiles: [usedProfile], registrationsUnread: "lost" }, profilesOnly: { profiles: [usedProfile] }, writes: { writes: [], cursor: null }, access: ["StoreMissing"], group: ["StoreMissing"], remove: ["StoreMissing"] });
  });
});

describe("client access and client grant", () => {
  test("read the grant of a registration and lower it with that revision, once, and leave the file of the profiles as it is", async () => {
    const { cli, cliWith, refusal, profiles } = await engineAt(signedIn);
    const before = fs.readFileSync(profiles);
    const read = await cliWith("client access", { principal });
    const request = { grant: levelled("read"), expectedRevision: revisionIn(read), edit };
    const saved = await cliWith("client grant", request);
    expect({
      read,
      saved,
      stale: refusal(await cliWith("client grant", request)),
      again: await cliWith("client access", { principal }),
      other: await cliWith("client access", { principal: tailscale(B) }),
      listed: await cli("client list"),
      same: fs.readFileSync(profiles).equals(before),
    }).toEqual({
      read: { grant: freshGrant(principal), revision: expect.any(String) },
      saved: { grant: levelled("read"), revision: expect.any(String) },
      stale: ["SettingsConflict"],
      again: saved,
      other: { grant: freshGrant(tailscale(B)), revision: expect.any(String) },
      listed: { profiles: [profile], registrations: [first, second] },
      same: true,
    });
  });
});

describe("client group", () => {
  test("keeps desktop control off for a registration, names the refused field, and turns a profile as before", async () => {
    const { cli, refusal, profiles } = await engineAt(signedIn);
    const before = fs.readFileSync(profiles);
    const group = (...flags: ReadonlyArray<string>) => cli("client group", ...flags);
    const answers = {
      on: refusal(await group("--registration", A.clientId, "--desktopControl", "true")),
      off: await group("--registration", A.clientId, "--desktopControl", "false"),
      both: refusal(await group("--registration", A.clientId, "--id", "default", "--desktopControl", "false")),
      neither: refusal(await group("--desktopControl", "false")),
      unknown: refusal(await group("--registration", "secret-client-CCCCCCCC", "--desktopControl", "false")),
      listed: await cli("client list"),
      same: fs.readFileSync(profiles).equals(before),
    };
    expect({ ...answers, profile: await group("--id", "default", "--desktopControl", "false") }).toEqual({
      on: ["InputInvalid", "/desktopControl"],
      off: first,
      both: ["InputInvalid", "/registration"],
      neither: ["InputInvalid", "/registration"],
      unknown: ["InputInvalid", "/registration"],
      listed: { profiles: [profile], registrations: [first, second] },
      same: true,
      profile: { id: "default", desktopControl: false },
    });
  });
});

describe("client remove", () => {
  test("answers with the entry it removed, a second one is unknown, and the grant ends with it", async () => {
    const { cli, cliWith, refusal, profiles } = await engineAt(signedIn);
    const before = fs.readFileSync(profiles);
    expect({
      removed: await cli("client remove", "--registration", A.clientId),
      again: refusal(await cli("client remove", "--registration", A.clientId)),
      access: refusal(await cliWith("client access", { principal })),
      listed: await cli("client list"),
      same: fs.readFileSync(profiles).equals(before),
    }).toEqual({ removed: first, again: ["InputInvalid", "/registration"], access: ["InputInvalid", "/principal"], listed: { profiles: [profile], registrations: [second] }, same: true });
  });
});

describe("the activity of this device", () => {
  test("records each change of a registration, a removal with the name it had, and no log line names one", async () => {
    const { cli, cliWith, logs } = await engineAt(signedIn);
    await cliWith("client grant", { grant: levelled("read"), expectedRevision: revisionIn(await cliWith("client access", { principal })), edit });
    await cliWith("client grant", { grant: levelled("read"), expectedRevision: "stale", edit });
    await cli("client group", "--registration", A.clientId, "--desktopControl", "true");
    await cli("client group", "--registration", A.clientId, "--desktopControl", "false");
    await cli("client remove", "--registration", A.clientId);
    await cli("client remove", "--registration", A.clientId);
    const { attempts, registrations: named } = Schema.decodeUnknownSync(Schema.Struct({ attempts: Schema.Array(Schema.Record(Schema.String, Schema.Json)), registrations: Schema.Json }))(await cli("activity device"));
    const writes = await cli("activity writes");
    const target = { clientId: A.clientId };
    const switched = { action: "client group", target: A.clientId, registration: true };
    const failed = (error: string) => ({ kind: "failed", error });
    expect({ attempts: attempts.map(({ id: _id, at: _at, by: _by, ...attempt }) => attempt), named, writes, naming: logs.filter((line) => line.includes("secret")) }).toEqual({
      attempts: [
        { action: "client remove", target, outcome: failed("InputInvalid") },
        { action: "client remove", target: { ...target, name: nameOf("A") }, outcome: { kind: "removed" } },
        { ...switched, wanted: false, outcome: { kind: "observed", value: false } },
        { ...switched, wanted: true, outcome: failed("InputInvalid") },
        { action: "client grant", target: principal, outcome: failed("SettingsConflict") },
        { action: "client grant", target: principal, outcome: { kind: "saved" } },
      ],
      named: [{ ...B, name: nameOf("B") }],
      writes: { writes: [], cursor: null, registrations: [{ ...B, name: nameOf("B") }] },
      naming: [],
    });
  });
});

test("a device without a registration lists none, refuses each action on one and makes no store, marker or key for it", async () => {
  const { cli, cliWith, refusal, root, keyCreations } = await engineAt();
  const created = keyCreations();
  const answers = {
    listed: await cli("client list"),
    access: refusal(await cliWith("client access", { principal })),
    grant: refusal(await cliWith("client grant", { grant: closedGrant(principal), expectedRevision: "r", edit })),
    group: refusal(await cli("client group", "--registration", A.clientId, "--desktopControl", "false")),
    remove: refusal(await cli("client remove", "--registration", A.clientId)),
  };
  expect({ ...answers, made: [registrationsFile(root), registrationsMarker(root)].filter((file) => fs.existsSync(file)), keys: keyCreations() - created }).toEqual({
    listed: { profiles: [profile], registrations: [] },
    access: ["InputInvalid", "/principal"],
    grant: ["InputInvalid", "/grant/principal"],
    group: ["InputInvalid", "/registration"],
    remove: ["InputInvalid", "/registration"],
    made: [],
    keys: 0,
  });
});

describe("the guides for the private network", () => {
  const commandsOf = (name: string, replaced: { readonly [word: string]: string } = {}) =>
    commandsIn(guides.find((guide) => guide.name === name)?.bytes.toString("utf8") ?? "").map((command) => command.split(" ").map((word) => replaced[word] ?? word));

  test("name the commands of Claude Code as OwnMCP does", () => {
    const offered: ReadonlyArray<LocalClient> = localClients;
    const claude = offered.find(({ id }) => id === "claude-code");
    const commands = [...commandsOf("tailscale.txt"), ...commandsOf("leave-remote.txt")].filter(([program]) => program === "claude");
    expect<unknown>(commands).toEqual([claude?.commands?.add.http?.("ADDRESS"), ["claude", "mcp", "login", "ownmcp"], claude?.commands?.remove]);
  });

  test("name the commands of OwnMCP that show the switch and remove one assistant", async () => {
    const { cli } = await engineAt(signedIn);
    const answers: unknown[] = [];
    for (const [program, ...words] of [...commandsOf("tailscale.txt"), ...commandsOf("leave-remote.txt", { ID: A.clientId })]) if (program === "ownmcp") answers.push(await cli(words.join(" ")));
    const refused = { error: expect.objectContaining({ _tag: "InputInvalid", paths: ["/on"] }) };
    expect(answers).toEqual([refused, expect.objectContaining({ on: false, state: "unmeasured" }), { profiles: [profile], registrations: [first, second] }, first]);
    expect(await cli("client list")).toEqual({ profiles: [profile], registrations: [second] });
  });
});
