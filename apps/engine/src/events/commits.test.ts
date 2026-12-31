import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AccountList, type Grant, GrantAccess, Principal } from "@ownmcp.dev/contracts/grant";
import { fencePreface, newFenceToken, preface } from "@ownmcp.dev/protocol/interface";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect, Fiber, Schema } from "effect";
import { requestLines, scratch } from "../../test/harness.ts";
import { actionCall, callAction, childEnvironment, childTarget, fixtureRecipe, fixtureSite, installationServedAt, integration, mcpAt, platformAt, runDaemon, scriptedLease, testEndpoint, testEngine } from "../../test/platform-engine.ts";
import { changesOf, described } from "../../test/recipe-changes.ts";
import { closeAll, enrolmentWith, gate, joinedIn, until } from "../../test/registered-accounts.ts";
import { withStoredEvents } from "../../test/stored-event.ts";
import { controlFrame, controlFrames, controlTags } from "../control-link.ts";
import type { Endpoint } from "../endpoint.ts";
import { freshGrant, Profiles, stdio } from "../profiles.ts";
import { endMarker } from "../session.ts";
import { dial, Transport } from "../transport.ts";
import { confirmed } from "./authority.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await closeAll();
});

const assistant = stdio("claude-code");

const other = stdio("default");

const work = stdio("work");

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const decodeAccounts = Schema.decodeUnknownSync(AccountList);

const decodeNamed = Schema.decodeUnknownSync(Schema.Struct({ unconfirmed: Schema.optionalKey(Schema.Array(Principal)) }));

const namedIn = (answer: unknown) => decodeNamed(answer).unconfirmed ?? [];

type Lease = ReturnType<typeof scriptedLease>["lease"];

type Given = { readonly executor?: Executor; readonly renew?: Lease["renew"]; readonly target?: Endpoint };

const engineWith = async (label: string, { executor = fixtureSite().executor, renew, target = testEndpoint(scratch("commits-endpoint")) }: Given = {}) => {
  const root = scratch(`commits-${label}`);
  const accounts = await joinedIn(root, 2);
  const [a = "", b = ""] = accounts;
  const grantOf = (principal: Principal): Grant => ({ ...freshGrant(principal), selection: { kind: "namedAccounts" }, entries: accounts.map((account) => ({ kind: "account", account, integration, level: "readWrite", exceptions: [] })) });
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [...["claude-code", "default"].map((id) => ({ id, desktopControl: true })), { id: "work", desktopControl: true, disconnected: true }], grants: [assistant, other, work].map(grantOf) }));
  const changes = changesOf();
  const { lease } = scriptedLease(() => Effect.succeed(executor));
  const profiles = Promise.withResolvers<Profiles>();
  const toolbox = Effect.andThen(Effect.map(Profiles, profiles.resolve), withStoredEvents);
  const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentWith({ ...lease, renew: renew ?? lease.renew }, new Map([[integration, fixtureRecipe]])), undefined, changes.follow, undefined, undefined, toolbox);
  await engine.announced;
  closers.push(engine.stop);
  return { ...changes, target, a, b, profiles: await profiles.promise };
};

type Engine = Awaited<ReturnType<typeof engineWith>>;

const dialled = async (target: Endpoint, first: Uint8Array) => {
  const duplex = await Effect.runPromise(dial(target).pipe(Effect.provide(Transport.layer)));
  closers.push(async () => duplex.destroy());
  await duplex.write(first);
  return duplex;
};

const assistantAt = async (target: Endpoint, link: "confirms" | "silent" | "unlinked" | "none", profile = "claude-code") => {
  const token = newFenceToken();
  const control = link === "none" || link === "unlinked" ? undefined : await dialled(target, fencePreface(token));
  const data = await dialled(target, preface("mcp", profile, installationServedAt(target), link === "none" ? undefined : token));
  const tags: number[] = [];
  let text = "";
  let received = 0;
  let ended = false;
  const confirm = (tag: number, byte: number) => (link === "confirms" ? control?.write(controlFrame(tag, byte)).catch(() => undefined) : undefined);
  void (async () => {
    for await (const chunk of data.readable) {
      const end = chunk.indexOf(endMarker);
      const taken = end === -1 ? chunk : chunk.subarray(0, end);
      text += new TextDecoder().decode(taken);
      received += taken.length;
      await confirm(controlTags.handed, received);
      if (end !== -1) return;
    }
  })()
    .catch(() => undefined)
    .then(() => {
      ended = true;
      if (link === "confirms") control?.destroy();
    });
  void (async () => {
    if (control !== undefined) for await (const { tag } of controlFrames(control.readable)) if (tag !== controlTags.paired) tags.push(tag);
  })().catch(() => undefined);
  let id = 0;
  const reads = async (account: string) => {
    id += 1;
    await data.write(new TextEncoder().encode(requestLines(["tools/call", { name: "stored_event", arguments: { account } }]).replace(/"id":\d+/u, `"id":${100 + id}`)));
    await until(async () => text.includes(`"id":${100 + id}`));
  };
  return { reads, tags, leaves: () => control?.destroy(), text: () => text, hasEnded: () => ended };
};

const without = async ({ target }: Engine, principal: Principal, account: string) => {
  const { grant, revision } = decodeAccess(await callAction(target, "client access", { principal }));
  return { grant: { ...grant, entries: grant.entries.filter((entry) => entry.kind === "account" && entry.account !== account) }, expectedRevision: revision, edit: { accepted: [], removed: [{ kind: "account", account, integration }] } } as const;
};

const closedFor = async (engine: Engine, principal: Principal, account: string) => callAction(engine.target, "client grant", await without(engine, principal, account));

const listedClients = Schema.decodeUnknownSync(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String, connectionEndedAt: Schema.optionalKey(Schema.DateTimeUtc), disconnected: Schema.optionalKey(Schema.Boolean) })) }));

const profileIn = async ({ target }: Engine, id = "claude-code") => listedClients(await callAction(target, "client list", { profilesOnly: true })).profiles.find((profile) => profile.id === id);

const endOf = async (engine: Engine, id?: string) => (await profileIn(engine, id))?.connectionEndedAt?.epochMilliseconds;

const stateOf = async ({ target, a }: Engine) => decodeAccounts(await callAction(target, "account list", {})).accounts.find(({ selector }) => selector === a)?.state;

const closed = (engine: Engine) => closedFor(engine, assistant, engine.a);

const changes: ReadonlyArray<readonly [string, (engine: Engine) => Promise<unknown>]> = [
  ["account pause", ({ target, a }) => callAction(target, "account pause", { account: a })],
  ["account disconnect", ({ target, a }) => callAction(target, "account disconnect", { account: a })],
  ["client grant", closed],
];

describe("a change that takes a stored event away from an open assistant", () => {
  test("names nobody once the assistant took it, and leaves its connection open", async () => {
    const seen = await Promise.all(
      changes.map(async ([name, change]) => {
        const engine = await engineWith(`taken-${name.replace(" ", "-")}`);
        const session = await assistantAt(engine.target, "confirms");
        await session.reads(engine.a);
        const answer = await change(engine);
        await session.reads(engine.b);
        return { name, named: namedIn(answer), ended: session.hasEnded(), next: session.text().includes(`news of ${engine.b}`) };
      }),
    );
    expect(seen).toEqual(changes.map(([name]) => ({ name, named: [], ended: false, next: true })));
  });

  test("names the assistant after its limit when nothing confirms, stops its command, and names it in every later change until the command is gone", async () => {
    const seen = await Promise.all(
      changes.map(async ([name, change]) => {
        const engine = await engineWith(`silent-${name.replace(" ", "-")}`);
        const session = await assistantAt(engine.target, "silent");
        await session.reads(engine.a);
        await session.reads(engine.b);
        const first = await change(engine);
        await until(async () => session.hasEnded() && session.tags.includes(controlTags.stop));
        const second = await callAction(engine.target, "account pause", { account: engine.b });
        session.leaves();
        await until(async () => namedIn(await callAction(engine.target, "account pause", { account: engine.b })).length === 0);
        return { name, first: namedIn(first), second: namedIn(second) };
      }),
    );
    expect(seen).toEqual(changes.map(([name]) => ({ name, first: [assistant], second: [assistant] })));
  }, 60_000);

  test("tells another assistant that pauses the account nothing about the one that did not confirm, and names it to the owner", async () => {
    const engine = await engineWith("paused-by-another");
    const session = await assistantAt(engine.target, "silent");
    await session.reads(engine.a);
    const helper = await mcpAt(engine.target, "default");
    closers.push(async () => helper.close());
    const told = (await helper.called("ownmcp_account_pause", { account: engine.a })).result?.["structuredContent"];
    expect({ told, owner: namedIn(await callAction(engine.target, "account pause", { account: engine.a })) }).toEqual({ told: { account: engine.a, state: "paused" }, owner: [assistant] });
  }, 60_000);

  test.skipIf(process.platform === "win32")("names the assistant while its command stands still behind an output that nobody reads, until that command is gone", async () => {
    const home = scratch("commits-blocked");
    const engine = await engineWith("blocked", { target: childTarget(home) });
    const output = path.join(home, "output");
    expect(Bun.spawnSync(["mkfifo", output]).exitCode).toBe(0);
    const unread = fs.openSync(output, "r+");
    closers.push(async () => fs.closeSync(unread));
    const command = Bun.spawn([process.execPath, "--preload", path.join(import.meta.dir, "..", "..", "test", "blocking-stdout.ts"), ...testEngine, "stdio", "--client-profile", "claude-code", "--installation", installationServedAt(engine.target)], {
      env: childEnvironment(home),
      stdin: "pipe",
      stdout: unread,
      stderr: "ignore",
    });
    const left = async () => {
      command.kill("SIGKILL");
      await command.exited;
    };
    closers.push(left);
    command.stdin.write(requestLines(["tools/call", { name: "stored_event", arguments: { account: engine.a, length: 1024 * 1024 } }]));
    await command.stdin.flush();
    await new Promise<void>((resolve) => fs.read(unread, new Uint8Array(1), 0, 1, null, () => resolve()));
    const paused = async () => namedIn(await callAction(engine.target, "account pause", { account: engine.a }));
    const held = [await paused(), await paused()];
    await left();
    await until(async () => (await paused()).length === 0);
    expect(held).toEqual([[assistant], [assistant]]);
  }, 60_000);

  test("shows the saved grant and its new revision while the change still waits for the assistant", async () => {
    const engine = await engineWith("access");
    const session = await assistantAt(engine.target, "silent");
    await session.reads(engine.a);
    const access = async () => decodeAccess(await callAction(engine.target, "client access", { principal: assistant }));
    const before = await access();
    let answered = false;
    const granting = closed(engine).then((answer) => {
      answered = true;
      return answer;
    });
    await until(async () => (await access()).revision !== before.revision);
    const shown = { ...(await access()), answered };
    session.leaves();
    const saved = decodeAccess(await granting);
    expect({ shown, accounts: shown.grant.entries.map((entry) => entry.kind === "account" && entry.account) }).toEqual({ shown: { grant: saved.grant, revision: saved.revision, answered: false }, accounts: [engine.b] });
  }, 60_000);

  test("holds back the deletion of the account's data until the assistant is done with it", async () => {
    const engine = await engineWith("deleted");
    const session = await assistantAt(engine.target, "silent");
    await session.reads(engine.a);
    const order: string[] = [];
    const ended = (name: string) => () => void order.push(name);
    const disconnecting = callAction(engine.target, "account disconnect", { account: engine.a }).then(ended("disconnected"));
    await until(async () => decodeAccounts(await callAction(engine.target, "account list", {})).accounts.some(({ selector, state }) => selector === engine.a && state === "disconnected"));
    const deleting = callAction(engine.target, "account delete-data", { account: engine.a, classes: ["mirror"] }).then(ended("deleted"));
    for (let round = 0; round < 5; round += 1) await callAction(engine.target, "account list", {});
    order.push("left");
    session.leaves();
    await Promise.all([disconnecting, deleting]);
    expect(order[0]).toBe("left");
  }, 60_000);

  test.each([
    ["account delete-data", ({ target }: Engine, account: string) => callAction(target, "account delete-data", { account, classes: ["mirror"] })],
    ["account delete", ({ target }: Engine, account: string) => callAction(target, "account delete", { account, files: "delete" })],
  ])("names an assistant in the answer to %s for as long as its command may still hand the account over", async (name, erase) => {
    const engine = await engineWith(name.replace(" ", "-"));
    const session = await assistantAt(engine.target, "silent");
    const erased = async (account: string) => namedIn(await erase(engine, account));
    for (const account of [engine.a, engine.b]) await session.reads(account);
    for (const account of [engine.a, engine.b]) await callAction(engine.target, "account disconnect", { account });
    const held = await erased(engine.a);
    session.leaves();
    await until(async () => namedIn(await callAction(engine.target, "account disconnect", { account: engine.b })).length === 0);
    expect({ held, later: await erased(engine.b) }).toEqual({ held: [assistant], later: [] });
  }, 60_000);

  test.each([
    ["withdrawn", (engine: Engine) => engine.withdraw(fixtureRecipe)],
    ["replaced", (engine: Engine) => engine.replace(described("Reads one conversation, repaired."))],
  ])("asks the assistant to confirm when the recipe of the account is %s", async (label, change) => {
    const engine = await engineWith(`recipe-${label}`);
    const session = await assistantAt(engine.target, "silent");
    await session.reads(engine.a);
    const before = [...session.tags];
    await change(engine);
    await until(async () => session.tags.length > 0);
    expect({ before, after: session.tags }).toEqual({ before: [], after: [controlTags.marker] });
  });
});

describe("a change whose caller leaves while an assistant does not confirm", () => {
  const steps: ReadonlyArray<readonly [string, (engine: Engine) => Promise<Effect.Effect<unknown, unknown>>, (engine: Engine) => Promise<boolean>]> = [
    [
      "client grant",
      async (engine) => actionCall(engine.target, "client grant", await without(engine, assistant, engine.a)),
      async ({ target, a }) => !decodeAccess(await callAction(target, "client access", { principal: assistant })).grant.entries.some((entry) => entry.kind === "account" && entry.account === a),
    ],
    ["account pause", async ({ target, a }) => actionCall(target, "account pause", { account: a }), async (engine) => (await stateOf(engine)) === "paused"],
    ["account disconnect", async ({ target, a }) => actionCall(target, "account disconnect", { account: a }), async (engine) => (await stateOf(engine)) === "disconnected"],
    ["client undo", async ({ target }) => actionCall(target, "client undo", { client: "claude-code" }), async (engine) => (await profileIn(engine))?.disconnected === true],
  ];

  test("keeps the change and still ends the connection", async () => {
    const seen = await Promise.all(
      steps.map(async ([name, call, isWritten]) => {
        const engine = await engineWith(`left-${name.replace(" ", "-")}`);
        const session = await assistantAt(engine.target, "silent");
        await session.reads(engine.a);
        const caller = Effect.runFork(await call(engine));
        const written = await until(() => isWritten(engine));
        const before = session.tags.includes(controlTags.stop);
        await Effect.runPromise(Fiber.interrupt(caller));
        for (let round = 0; round < 2 && !session.tags.includes(controlTags.stop); round += 1) await until(async () => session.hasEnded() && session.tags.includes(controlTags.stop));
        return { name, written, before, ended: session.hasEnded() && session.tags.includes(controlTags.stop), kept: await isWritten(engine), shown: (await endOf(engine)) !== undefined };
      }),
    );
    expect(seen).toEqual(steps.map(([name]) => ({ name, written: true, before: false, ended: true, kept: true, shown: name !== "client undo" })));
  }, 60_000);
});

describe("the time at which OwnMCP ended a connection", () => {
  test("is shown for the assistant that did not confirm alone, until that assistant uses OwnMCP again", async () => {
    const engine = await engineWith("ended-at");
    const [silent, confirming] = [await assistantAt(engine.target, "silent"), await assistantAt(engine.target, "confirms", "default")];
    for (const session of [silent, confirming]) await session.reads(engine.a);
    const open = await endOf(engine);
    const from = Date.now();
    await callAction(engine.target, "account pause", { account: engine.a });
    const ended = (await endOf(engine)) ?? 0;
    const other = await endOf(engine, "default");
    const again = await mcpAt(engine.target, "claude-code");
    closers.push(async () => again.close());
    await again.called("ownmcp_account_list", {});
    await until(async () => (await endOf(engine)) === undefined);
    expect({ open, isWithin: from <= ended && ended <= Date.now(), other, after: await endOf(engine) }).toEqual({ open: undefined, isWithin: true, other: undefined, after: undefined });
  }, 60_000);
});

describe("the undo of an assistant", () => {
  test.each([
    ["that is closed names nobody", "closed", []],
    ["that confirms on both of its connections names nobody", "confirms", []],
    ["with a connection without a control link names it", "none", [assistant]],
    ["with a connection whose control link has not come yet names it", "unlinked", [assistant]],
  ] as const)("%s", async (_, link, wanted) => {
    const engine = await engineWith(`undo-${link}`);
    if (link !== "closed") for (let count = 0; count < 2; count += 1) await (await assistantAt(engine.target, link)).reads(engine.a);
    expect(namedIn(await callAction(engine.target, "client undo", { client: "claude-code" }))).toEqual([...wanted]);
  }, 60_000);

  test("names nobody for a connection that OwnMCP refused, although that one confirms nothing", async () => {
    const engine = await engineWith("undo-refused");
    const undo = async () => namedIn(await callAction(engine.target, "client undo", { client: "claude-code" }));
    const first = await undo();
    await (await assistantAt(engine.target, "silent")).reads(engine.a);
    expect([first, await undo()]).toEqual([[], []]);
  }, 60_000);

  test("names it again for a second profile whose command is still there, until another assistant has that profile", async () => {
    const engine = await engineWith("undo-second");
    const connect = (profile: string, program: string) => Effect.runPromise(engine.profiles.open(profile, program));
    for (const profile of ["work", "claude-code"]) await connect(profile, "claude-code");
    await (await assistantAt(engine.target, "silent", "work")).reads(engine.a);
    const undo = async () => namedIn(await callAction(engine.target, "client undo", { client: "claude-code" }));
    const held = [await undo(), await undo()];
    await Effect.runPromise(Effect.flatMap(engine.profiles.trying("work", "codex-cli"), (trial) => trial((ready) => ready, () => false)));
    const afterFailure = await undo();
    await connect("work", "codex-cli");
    expect({ held, afterFailure, taken: await undo() }).toEqual({ held: [[work], [work]], afterFailure: [work], taken: [] });
  }, 60_000);

  test("names what each program that ends with it has not confirmed, until one of them connects again", async () => {
    const engine = await engineWith("undo-shared");
    const connect = (profile: string, program: string) => Effect.runPromise(engine.profiles.open(profile, program));
    const undo = async (client: "claude-code" | "codex-cli") => namedIn(await callAction(engine.target, "client undo", { client, others: true })).map((principal) => ("profile" in principal ? principal.profile : principal.entry)).toSorted();
    await connect("work", "codex-cli");
    await (await assistantAt(engine.target, "silent", "work")).reads(engine.a);
    const alone = await undo("codex-cli");
    for (const program of ["claude-code", "codex-cli"]) await connect("claude-code", program);
    await (await assistantAt(engine.target, "silent")).reads(engine.a);
    const first = await undo("claude-code");
    await connect("default", "codex-cli");
    const both = [first, await undo("codex-cli")];
    for (const profile of ["claude-code", "work"]) await connect(profile, "codex-cli");
    expect({ alone, both, back: await undo("claude-code") }).toEqual({ alone: ["work"], both: [["claude-code", "work"], ["claude-code", "work"]], back: [] });
  }, 60_000);
});

describe("a connect that fails after its assistant has read a stored event", () => {
  test("names the assistant that does not confirm", async () => {
    const engine = await engineWith("connect-failed");
    const read = Effect.promise(async () => (await assistantAt(engine.target, "silent", "work")).reads(engine.a));
    const connecting = Effect.flatMap(engine.profiles.trying("work", "codex-cli"), (trial) => trial((ready) => Effect.andThen(ready, read), () => false));
    expect((await Effect.runPromise(confirmed(connecting))).unconfirmed).toEqual([work]);
  }, 60_000);
});

describe("a change of a right", () => {
  test("answers while a write to the site is still out and a new grant waits for that write", async () => {
    const site = fixtureSite();
    const held = gate();
    const engine = await engineWith("write-out", { executor: { ...site.executor, write: (request) => Effect.tap(site.executor.write(request), () => held.wait) } });
    const order: string[] = [];
    const ended = (name: string) => () => void order.push(name);
    const writer = await mcpAt(engine.target, "default");
    closers.push(async () => writer.close());
    const writing = writer.called("send_message", { account: engine.a, conversation: "c-1", text: "hello", intentId: "i-1" }).then(ended("written"));
    await held.reached;
    const granting = closedFor(engine, other, engine.b).then(ended("granted"));
    for (let round = 0; round < 5; round += 1) await callAction(engine.target, "account list", {});
    await callAction(engine.target, "account pause", { account: engine.b }).then(ended("paused"));
    await engine.withdraw(fixtureRecipe).then(ended("withdrawn"));
    await callAction(engine.target, "client undo", { client: "claude-code" }).then(ended("undone"));
    held.open();
    await Promise.all([writing, granting]);
    expect({ first: order.slice(0, 3), then: order.slice(3).sort() }).toEqual({ first: ["paused", "withdrawn", "undone"], then: ["granted", "written"] });
  }, 30_000);

  test("answers while a new recipe still waits for the Chrome of its account", async () => {
    const held = gate();
    const engine = await engineWith("chrome-out", { renew: (_, change) => Effect.andThen(Effect.sync(() => change?.()), held.wait) });
    const order: string[] = [];
    const replacing = engine.replace(described("Reads one conversation, repaired.")).then(() => order.push("replaced"));
    await held.reached;
    await callAction(engine.target, "account pause", { account: engine.b });
    order.push("paused");
    held.open();
    await replacing;
    expect(order).toEqual(["paused", "replaced"]);
  }, 30_000);
});
