import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Entry, Grant, Level } from "@ownmcp.dev/contracts/grant";
import { readAttempt } from "@ownmcp.dev/core/attempt";
import type { Executor } from "@ownmcp.dev/core/executor";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Clock, Effect, Layer, Logger, Option, Result, SubscriptionRef } from "effect";
import { PlatformTools, WriteJournal } from "../src/admission.ts";
import { fencedFor } from "../src/policy.ts";
import { desktop, layerProfiles } from "../src/profiles.ts";
import { connect } from "../src/transport.ts";
import { accountsOf } from "./admission-seams.ts";
import { actionOver, callAction, grantOver, enrolled, entryEngine, entryProfiles, fixtureSite, integration, json, platformAt, withJournal, withSettings } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-authority-"));
  directories.push(directory);
  return directory;
};

const started = async (site: ReturnType<typeof fixtureSite>, clock?: Clock.Clock, accounts: ReadonlyArray<string> = ["a"]) => {
  const engine = await entryEngine(made, accounts.map((account) => enrolled(account)), site, clock);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await engine.stop();
  };
  stops.push(stop);
  return { ...engine, stop };
};

const levelled = (profile: string, defaultLevel: "readWrite" | "none"): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });

const granted = async (target: Parameters<typeof callAction>[0], profiles: ReadonlyArray<string> = entryProfiles) => {
  for (const profile of profiles) await grantOver(target, levelled(profile, "readWrite"), ["a"]);
};

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null;

const fieldOf = (value: unknown, ...path: ReadonlyArray<string>): unknown => path.reduce<unknown>((held, key) => (isRecord(held) ? held[key] : undefined), value);

const errorClassOf = (result: unknown) => fieldOf(result, "_meta", "ownmcp/error", "class");

const attemptIdOf = (result: unknown) => fieldOf(result, "_meta", "ownmcp/attempt", "attemptId");

const outcomeOf = <A>(result: Result.Result<A, { readonly _tag: string }>) => (Result.isSuccess(result) ? result.success : result.failure._tag);

const message = { conversation: "c-1", text: "hi" };

const lost = { conversation: "c-1", text: "lost" };

const lostSite = () => fixtureSite((request) => (request.operation === "sendMessage" && request.body?.includes("lost") === true ? json(202, { status: "accepted" }) : undefined));

const ownerScope = "local-user/local";

const byIntent = (intentId: string) => ({ tool: "send_message", account: "a", intentId });

const shown = (record: unknown) => ({ principal: fieldOf(record, "principal"), receipt: fieldOf(record, "receipt") });

const sentAndRead = async (engine: Awaited<ReturnType<typeof started>>, profile: string) => {
  const client = await engine.stdio(profile);
  const id = attemptIdOf(await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "k1" } }));
  return { id, read: shown((await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("k1") })).structuredContent) };
};

const settledAtOf = (root: string, scope: string, intent: string) =>
  withJournal(root, "retained", (journal) => Effect.map(journal.attemptByIntent("a", scope, intent), Option.map(({ settledAt }) => settledAt)));

const settledCommitted = (root: string, claim: string) =>
  withJournal(root, "retained", (journal) => journal.settle(claim, { outcome: "committed", value: { id: "c-1-m9" }, continuation: { read: "get_conversation", id: "c-1" } }, "succeeded"));

describe("the owner and the client profiles through the real entries", () => {
  test("A1: the owner's tool call reads and writes over RPC, and each claim lies in the owner scope", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const read = await actionOver(engine.target, "tool call", { tool: "whoami", account: "a", input: {} });
    const written = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "k1" });
    await engine.stop();
    const claims = await engine.claims();
    expect({ read: outcomeOf(read), written: outcomeOf(written), scopes: claims.map(({ scope }) => scope), mutations: site.mutations() }).toEqual({
      read: { result: { id: "a" }, observation: { source: "live", readAt: expect.any(Number), attribution: { author: null } } },
      written: { result: { id: "c-1-m2" }, attemptId: expect.any(String) },
      scopes: [ownerScope, ownerScope],
      mutations: 1,
    });
  });

  test("A2: the owner over RPC and the profiles default, local and local-user over stdio write one intent id, account and content as four attempts, and each reads its own", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await granted(engine.target);
    const owner = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "k1" });
    const profiles: Array<Awaited<ReturnType<typeof sentAndRead>>> = [];
    for (const profile of entryProfiles) profiles.push(await sentAndRead(engine, profile));
    const ids = [fieldOf(outcomeOf(owner), "attemptId"), ...profiles.map(({ id }) => id)];
    const ownerRead = shown(outcomeOf(await actionOver(engine.target, "attempt show", byIntent("k1"))));
    await engine.stop();
    const claims = await engine.claims();
    expect({ mutations: site.mutations(), scopes: claims.map(({ scope }) => scope).sort(), distinct: new Set(ids).size, reads: [ownerRead, ...profiles.map(({ read }) => read)] }).toEqual({
      mutations: 4,
      scopes: ["default", "local", "local-user", ownerScope],
      distinct: 4,
      reads: [
        { principal: { entry: "owner" }, receipt: ids[0] },
        { principal: { entry: "stdio", profile: "default" }, receipt: ids[1] },
        { principal: { entry: "stdio", profile: "local" }, receipt: ids[2] },
        { principal: { entry: "stdio", profile: "local-user" }, receipt: ids[3] },
      ],
    });
  });

  test("A3: principal, owner, subject or scope at the top of tool call or inside a tool input, over RPC and MCP, is InputInvalid with no claim", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await granted(engine.target, ["default"]);
    const client = await engine.stdio("default");
    const claimed = { principal: { entry: "owner" }, owner: true, subject: "a", scope: ownerScope };
    const refusals = [];
    for (const [field, value] of Object.entries(claimed)) {
      const top = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "k1", [field]: value });
      const nested = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: { ...message, [field]: value }, intentId: "k1" });
      const viaMcp = await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "k1", [field]: value } });
      refusals.push([field, outcomeOf(top), outcomeOf(nested), errorClassOf(viaMcp)]);
    }
    await engine.stop();
    expect({ refusals, claims: await engine.claims(), requests: site.requests() }).toEqual({
      refusals: Object.keys(claimed).map((field) => [field, "InputInvalid", "InputInvalid", "InputInvalid"]),
      claims: [],
      requests: [],
    });
  });

  test("A4: account, intentId or repeatOf inside the input of tool call is InputInvalid at its own path with no claim", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const controls = { account: "a", intentId: "k2", repeatOf: "c-0" };
    const refusals = [];
    for (const [field, value] of Object.entries(controls)) {
      const refused = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: { ...message, [field]: value }, intentId: "k1" });
      refusals.push(Result.isFailure(refused) ? [refused.failure._tag, fieldOf(refused.failure, "paths")] : refused.success);
    }
    await engine.stop();
    expect({ refusals, claims: await engine.claims(), requests: site.requests() }).toEqual({
      refusals: [
        ["InputInvalid", ["/input/account"]],
        ["InputInvalid", ["/input/intentId"]],
        ["InputInvalid", ["/input/repeatOf"]],
      ],
      claims: [],
      requests: [],
    });
  });

  test("A5: a profile the store does not hold gets no connection, and a profile without a grant gets GrantDenied for attempt show and InvalidParams for a platform tool with no dispatch", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const unknown = await engine.stdio("ghost").then(
      () => "connected",
      () => "refused",
    );
    const client = await engine.stdio("local");
    const shownAttempt = errorClassOf(await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("k1") }));
    const hidden = await client.callTool({ name: "whoami", arguments: { account: "a" } }).then(
      (result) => errorClassOf(result),
      (error: unknown) => fieldOf(error, "code"),
    );
    await engine.stop();
    expect({ unknown, shownAttempt, hidden, claims: await engine.claims(), requests: site.requests() }).toEqual({ unknown: "refused", shownAttempt: "GrantDenied", hidden: -32602, claims: [], requests: [] });
  });

  test("A6: with account a paused the owner selects it, reads its attempt and sets its limit, and a live call is AccountPaused", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const first = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "k1" });
    await Effect.runPromise(SubscriptionRef.set(engine.source, [enrolled("a", true)]));
    const before = site.requests().length;
    const explicit = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "k1" });
    const selected = await actionOver(engine.target, "tool call", { tool: "send_message", input: message, intentId: "k1" });
    const record = await actionOver(engine.target, "attempt show", byIntent("k1"));
    const { revision } = await withSettings(engine.root, (stores) => stores.limits.show({ account: "a", key: "day", name: null }));
    const limit = await actionOver(engine.target, "limit set", { account: "a", key: "day", limit: 150, expectedRevision: revision });
    const live = await actionOver(engine.target, "tool call", { tool: "whoami", account: "a", input: {} });
    const whilePaused = site.requests().length - before;
    await engine.stop();
    const id = fieldOf(outcomeOf(first), "attemptId");
    expect({ explicit: outcomeOf(explicit), selected: outcomeOf(selected), record: fieldOf(outcomeOf(record), "state"), limit: fieldOf(outcomeOf(limit), "status"), live: outcomeOf(live), whilePaused }).toEqual({
      explicit: { result: { duplicateOf: id, outcome: "committed" } },
      selected: { result: { duplicateOf: id, outcome: "committed" } },
      record: "committed",
      limit: "applied",
      live: "AccountPaused",
      whilePaused: 0,
    });
  });

  test("A7: a read held at the origin while client grant reduces the profile to none ends GrantDenied, and its claim is settled", async () => {
    const site = fixtureSite();
    const reached = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    const held: Executor = {
      ...site.executor,
      read: (request) => (request.operation === "session" ? Effect.andThen(Effect.promise(() => (reached.resolve(), opened.promise)), site.executor.read(request)) : site.executor.read(request)),
    };
    const engine = await started({ ...site, executor: held });
    await granted(engine.target, ["default"]);
    const client = await engine.stdio("default");
    const pending = client.callTool({ name: "whoami", arguments: { account: "a" } });
    await reached.promise;
    await grantOver(engine.target, levelled("default", "none"), ["a"]);
    opened.resolve();
    const answer = await pending;
    await engine.stop();
    const claims = await engine.claims();
    expect({ answer: errorClassOf(answer), structured: answer.structuredContent, claims: claims.map(({ operation, state, outcome }) => [operation, state, outcome]) }).toEqual({
      answer: "GrantDenied",
      structured: undefined,
      claims: [["session", "settled", "committed"]],
    });
  });
});

const shiftable = () => {
  const real = Clock.Clock.defaultValue();
  let offset = 0;
  const millis = () => real.currentTimeMillisUnsafe() + offset;
  const nanos = () => real.currentTimeNanosUnsafe() + BigInt(offset) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => real.sleep(duration),
  };
  return { clock, advance: (ms: number) => void (offset += ms) };
};

describe("the owner's command line", () => {
  test("O1: the owner writes through cli tool call and the profiles over stdio with one intent id, account and content, and the owner reads its own attempt by intent and by attempt id", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await granted(engine.target);
    const owner = await engine.cli(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-", "--intent-id", "k1"], JSON.stringify(message));
    const ownerId = fieldOf(owner.output, "attemptId");
    const profiles = await Promise.all(entryProfiles.map((profile) => sentAndRead(engine, profile)));
    const intended = await engine.cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", "k1"]);
    const handled = await engine.cli(["attempt", "show", "--attemptId", String(ownerId)]);
    await engine.stop();
    const claims = await engine.claims();
    expect({
      owner: owner.exitCode,
      claims: claims.length,
      intended: shown(intended.output),
      handled: shown(handled.output),
      profiles: profiles.map(({ id, read: { principal, receipt } }) => ({ principal, own: receipt === id })),
    }).toEqual({
      owner: 0,
      claims: 4,
      intended: { principal: { entry: "owner" }, receipt: ownerId },
      handled: { principal: { entry: "owner" }, receipt: ownerId },
      profiles: entryProfiles.map((profile) => ({ principal: { entry: "stdio", profile }, own: true })),
    });
  });

  test("O2: a committed attempt read through cli attempt show an hour later carries the settle time of the journal", async () => {
    const site = fixtureSite();
    const { clock, advance } = shiftable();
    const engine = await started(site, clock);
    const written = await engine.cli(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-", "--intent-id", "o2"], JSON.stringify(message));
    advance(3_600_000);
    const read = await engine.cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", "o2"]);
    await engine.stop();
    const settledAt = Option.getOrThrow(await settledAtOf(engine.root, ownerScope, "o2"));
    expect({ written: written.exitCode, state: fieldOf(read.output, "state"), settledAt: fieldOf(read.output, "settledAt") }).toEqual({
      written: 0,
      state: "committed",
      settledAt: settledAt === null ? null : new Date(settledAt).toISOString(),
    });
  });
});

const lostWithoutIntent = async () => {
  const site = lostSite();
  const engine = await started(site);
  await granted(engine.target, ["default", "local"]);
  const client = await engine.stdio("default");
  const sent = await client.callTool({ name: "send_message", arguments: { ...lost, account: "a" } });
  const listed = (await client.callTool({ name: "ownmcp_attempt_list", arguments: { tool: "send_message", account: "a" } })).structuredContent;
  return { site, engine, client, sent, listed };
};

const claimIdOf = async (engine: { readonly claims: () => Promise<ReadonlyArray<{ readonly id: string }>> }) => {
  const [claim] = await engine.claims();
  return claim?.id;
};

describe("a write whose first reply was lost without an intent id", () => {
  test("L1: attempt list returns that write once with its attempt id and maybe_committed", async () => {
    const { engine, sent, listed } = await lostWithoutIntent();
    await engine.stop();
    expect({ sent: errorClassOf(sent), listed }).toEqual({ sent: "OutcomeUnknown", listed: { attempts: [{ attemptId: await claimIdOf(engine), state: "maybe_committed" }] } });
  });

  test("the description of the write names a read that returns that write for the same tool and account", async () => {
    const { engine, client, listed } = await lostWithoutIntent();
    const description = (await client.listTools()).tools.find((tool) => tool.name === "send_message")?.description ?? "";
    const named = /read (\S+) with this tool and account/u.exec(description)?.[1] ?? "no read";
    const read = (await client.callTool({ name: named, arguments: { tool: "send_message", account: "a" } })).structuredContent;
    await engine.stop();
    expect({ read, writes: fieldOf(listed, "attempts", "length") }).toEqual({ read: listed, writes: 1 });
  });

  test("L2: attempt show with the listed attempt id returns the stored state", async () => {
    const { engine, client, listed } = await lostWithoutIntent();
    const read = (await client.callTool({ name: "ownmcp_attempt_show", arguments: { attemptId: String(fieldOf(listed, "attempts", "0", "attemptId")) } })).structuredContent;
    await engine.stop();
    expect(read).toEqual({ state: "maybe_committed", retry: "check_first", attemptId: await claimIdOf(engine), until: expect.any(String), principal: { entry: "stdio", profile: "default" }, settledAt: expect.any(String) });
  });

  test("L3: attempt list of another profile and of the owner is empty", async () => {
    const { engine } = await lostWithoutIntent();
    const other = (await (await engine.stdio("local")).callTool({ name: "ownmcp_attempt_list", arguments: { tool: "send_message", account: "a" } })).structuredContent;
    const owner = await actionOver(engine.target, "attempt list", { tool: "send_message", account: "a" });
    await engine.stop();
    expect({ other, owner: outcomeOf(owner), claims: (await engine.claims()).length }).toEqual({ other: { attempts: [] }, owner: { attempts: [] }, claims: 1 });
  });
});

describe("the attempt list of the owner", () => {
  test("L8: three owner writes list as 2 rows with limit 2, 1 row with limit 1 and 3 rows without a limit", async () => {
    const engine = await started(fixtureSite());
    for (let index = 0; index < 3; index += 1) {
      const written = await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: { conversation: "c-1", text: `t${index}` }, intentId: `q${index}` });
      if (Result.isFailure(written)) throw new Error(`write ${index} failed: ${written.failure._tag}`);
    }
    const lengthOf = async (input: object) => {
      const attempts = fieldOf(outcomeOf(await actionOver(engine.target, "attempt list", { tool: "send_message", account: "a", ...input })), "attempts");
      return Array.isArray(attempts) ? attempts.length : attempts;
    };
    expect({ two: await lengthOf({ limit: 2 }), one: await lengthOf({ limit: 1 }), none: await lengthOf({}) }).toEqual({ two: 2, one: 1, none: 3 });
  });
});

describe("the first success and recovery codecs", () => {
  const firstSuccess = async () => {
    const site = lostSite();
    const engine = await started(site);
    await granted(engine.target, ["default"]);
    const client = await engine.stdio("default");
    const first = await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "f1" } });
    return { site, engine, client, first };
  };

  test("F1: a first success over MCP holds the tool output alone and names its attempt id in _meta", async () => {
    const { engine, first } = await firstSuccess();
    await engine.stop();
    expect({ structured: first.structuredContent, attemptId: attemptIdOf(first) }).toEqual({ structured: { id: "c-1-m2" }, attemptId: await claimIdOf(engine) });
  });

  test("F2: the replay over MCP is the receipt of the first success and names no attempt id", async () => {
    const { engine, client, first } = await firstSuccess();
    const replay = await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "f1" } });
    await engine.stop();
    expect({ structured: replay.structuredContent, attempt: fieldOf(replay, "_meta", "ownmcp/attempt") }).toEqual({ structured: { duplicateOf: attemptIdOf(first), outcome: "committed" }, attempt: undefined });
  });

  test("F3: a lost reply over MCP is OutcomeUnknown with check_outcome, and attempt show by intent reads maybe_committed and then the committed record", async () => {
    const { engine, client } = await firstSuccess();
    const unknown = await client.callTool({ name: "send_message", arguments: { ...lost, account: "a", intentId: "f3" } });
    const uncertain = (await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("f3") })).structuredContent;
    const claim = (await engine.claims()).find(({ outcome }) => outcome === "maybe_committed");
    await settledCommitted(engine.root, claim?.id ?? "");
    const settled = (await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("f3") })).structuredContent;
    await engine.stop();
    expect({ error: fieldOf(unknown, "_meta", "ownmcp/error"), attempt: fieldOf(unknown, "_meta", "ownmcp/attempt"), uncertain: fieldOf(uncertain, "state"), settled }).toEqual({
      error: { class: "OutcomeUnknown", code: "outcome_unknown", nextAction: { kind: "check_outcome" } },
      attempt: undefined,
      uncertain: "maybe_committed",
      settled: { state: "committed", receipt: claim?.id, value: { id: "c-1-m9" }, continuation: { read: "get_conversation", id: "c-1" }, principal: { entry: "stdio", profile: "default" }, settledAt: expect.any(String) },
    });
  });

  const toolCall = ["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-"];

  test("F7: cli tool call prints a first success with its attempt id, its replay as the receipt, and a lost reply as the OutcomeUnknown envelope with exit code 1", async () => {
    const site = lostSite();
    const engine = await started(site);
    const first = await engine.cli([...toolCall, "--intent-id", "f7"], JSON.stringify(message));
    const replay = await engine.cli([...toolCall, "--intent-id", "f7"], JSON.stringify(message));
    const unknown = await engine.cli([...toolCall, "--intent-id", "f7-lost"], JSON.stringify(lost));
    await engine.stop();
    const claims = await engine.claims();
    const firstId = claims.find(({ outcome }) => outcome === "committed")?.id ?? "no committed claim";
    expect({ first, replay, unknown }).toEqual({
      first: { exitCode: 0, output: { result: { id: "c-1-m2" }, attemptId: firstId } },
      replay: { exitCode: 0, output: { result: { duplicateOf: firstId, outcome: "committed" } } },
      unknown: { exitCode: 1, output: { error: { _tag: "OutcomeUnknown", code: "outcome_unknown" } } },
    });
  });

  test("F8: cli attempt show by intent and by attempt id reads a lost reply as maybe_committed and then the committed record", async () => {
    const site = lostSite();
    const engine = await started(site);
    await engine.cli([...toolCall, "--intent-id", "f8"], JSON.stringify(lost));
    const listed = await engine.cli(["attempt", "list", "--tool", "send_message", "--account", "a"]);
    const id = String(fieldOf(listed.output, "attempts", "0", "attemptId"));
    const reads = async () => [await engine.cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", "f8"]), await engine.cli(["attempt", "show", "--attemptId", id])].map(({ output }) => output);
    const uncertain = await reads();
    await settledCommitted(engine.root, id);
    const settled = await reads();
    await engine.stop();
    const committed = { state: "committed", receipt: id, value: { id: "c-1-m9" }, continuation: { read: "get_conversation", id: "c-1" }, principal: { entry: "owner" }, settledAt: expect.any(String) };
    expect({ uncertain: uncertain.map((output) => fieldOf(output, "state")), settled }).toEqual({ uncertain: ["maybe_committed", "maybe_committed"], settled: [committed, committed] });
  });
});

const desktopPrincipal = { entry: "desktop" } as const;

const on = (account: string, level: Level, exceptions: ReadonlyArray<string> = []): Entry => ({ kind: "account", account, integration, level, exceptions });

const desktopOver = (target: Parameters<typeof callAction>[0], entries: ReadonlyArray<Entry>, present: ReadonlyArray<string> = ["a"]) =>
  grantOver(target, { principal: desktopPrincipal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries }, present);

const replyOf = <A, E>(result: Result.Result<A, E>) => (Result.isSuccess(result) ? result.success : result.failure);

const desktopScope = "local-user/desktop";

const unknownTool = { _tag: "InputInvalid", details: [{ origin: "core", text: "No tool of this name is in catalog list." }, { origin: "caller", text: "<tool>" }], paths: ["/tool"] };

const shapes = [
  ["whoami", { input: {} }],
  ["whoami", { input: { extra: 1 } }],
  ["send_message", { input: message }],
  ["send_message", { input: message, intentId: "k1" }],
] as const;

const unnamed = (reply: unknown, tool: string) => JSON.parse(JSON.stringify(reply).replaceAll(JSON.stringify(tool), JSON.stringify("<tool>")));

const hiddenBeside = async (target: Parameters<typeof callAction>[0]) => {
  const pairs = [];
  for (const [tool, shape] of shapes) {
    const hidden = replyOf(await actionOver(target, "catalog call", { tool, account: "a", ...shape }));
    const uninstalled = replyOf(await actionOver(target, "catalog call", { tool: "uninstalled", account: "a", ...shape }));
    pairs.push([unnamed(hidden, tool), unnamed(uninstalled, "uninstalled")]);
  }
  return pairs;
};

const exitOver = async (target: Parameters<typeof callAction>[0], payload: object) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The daemon does not listen.");
  try {
    const request = { _tag: "Request", id: "1", tag: "catalog call", payload, headers: [] };
    await duplex.write(Buffer.concat([preface("rpc"), new TextEncoder().encode(`${JSON.stringify(request)}\n`)]));
    const decoder = new TextDecoder();
    let seen = "";
    for await (const chunk of duplex.readable) {
      seen += decoder.decode(chunk, { stream: true });
      const line = seen.split("\n").find((candidate) => candidate.includes('"_tag":"Exit"'));
      if (line !== undefined) return fieldOf(JSON.parse(line), "exit");
    }
    throw new Error(`The connection ended before an exit: ${seen}`);
  } finally {
    duplex.destroy();
  }
};

const refusalOf = (exit: unknown) => {
  const error = fieldOf(exit, "cause", "0", "error");
  return [fieldOf(error, "_tag"), fieldOf(error, "paths")];
};

const shownAsDesktop = (root: string, attemptId: string) => {
  const seams = Layer.mergeAll(platformAt(root).platform, accountsOf([{ kind: "account", account: "a", integration }]), Layer.succeed(PlatformTools)({ current: Effect.succeed([{ name: "send_message", effect: "write" as const, integration }]) }));
  const stores = Layer.mergeAll(seams, layerProfiles(path.join(root, "profiles.json")).pipe(Layer.provide(seams))).pipe(Layer.provide(Logger.layer([])));
  const read = Effect.gen(function* () {
    return yield* readAttempt(yield* fencedFor(desktop), { attemptId }, yield* WriteJournal);
  });
  return Effect.runPromise(read.pipe(Effect.provide(stores)));
};

describe("the writes of this device", () => {
  test("the owner sees the writes of two assistants, of the app and of the owner newest first with their callers, without the read and without content, and an unknown account is refused", async () => {
    const engine = await started(fixtureSite());
    await granted(engine.target, ["default", "local"]);
    await desktopOver(engine.target, [on("a", "readWrite")]);
    const [first, second] = [await engine.stdio("default"), await engine.stdio("local")];
    await actionOver(engine.target, "tool call", { tool: "whoami", account: "a", input: {} });
    await first.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "w1" } });
    await actionOver(engine.target, "tool call", { tool: "send_message", account: "a", input: message, intentId: "w2" });
    await second.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "w3" } });
    await actionOver(engine.target, "catalog call", { tool: "send_message", account: "a", input: message, intentId: "w4" });
    const answer = outcomeOf(await actionOver(engine.target, "activity writes", {}));
    const unknown = outcomeOf(await actionOver(engine.target, "activity writes", { account: "nobody" }));
    await engine.stop();
    const write = { attemptId: expect.any(String), tool: "send_message", account: "a", integration, state: "committed", at: expect.anything(), settledAt: expect.anything() };
    expect(unknown).toBe("InputInvalid");
    expect(answer).toEqual({ writes: [{ entry: "desktop" }, { entry: "stdio", profile: "local" }, { entry: "owner" }, { entry: "stdio", profile: "default" }].map((by) => ({ ...write, by })), cursor: null, registrations: [] });
  });
});

describe("the desktop through catalog list and catalog call", () => {
  test("D1: with read on account a, catalog call reads whoami as the desktop, and its claim lies in the desktop scope", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "read")]);
    const read = await actionOver(engine.target, "catalog call", { tool: "whoami", account: "a", input: {} });
    await engine.stop();
    expect({ read: outcomeOf(read), scopes: (await engine.claims()).map(({ scope }) => scope) }).toEqual({
      read: { result: { id: "a" }, observation: { source: "live", readAt: expect.any(Number), attribution: { author: null } } },
      scopes: [desktopScope],
    });
  });

  test("D2: without a desktop grant and with both tools excepted, each of four calls answers as for an uninstalled tool, and at level none both answer GrantDenied, all with no claim and no handoff", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const missing = await hiddenBeside(engine.target);
    await desktopOver(engine.target, [on("a", "readWrite", ["whoami", "send_message"])]);
    const excepted = await hiddenBeside(engine.target);
    await desktopOver(engine.target, [on("a", "none")]);
    const none = [
      outcomeOf(await actionOver(engine.target, "catalog call", { tool: "whoami", account: "a", input: {} })),
      outcomeOf(await actionOver(engine.target, "catalog call", { tool: "send_message", account: "a", input: message, intentId: "k1" })),
    ];
    await engine.stop();
    const hidden = shapes.map(() => [unknownTool, unknownTool]);
    expect({ missing, excepted, none, claims: (await engine.claims()).length, handoffs: engine.acquired(), requests: site.requests() }).toEqual({
      missing: hidden,
      excepted: hidden,
      none: ["GrantDenied", "GrantDenied"],
      claims: 0,
      handoffs: [],
      requests: [],
    });
  });

  test("D3: with the desktop grant at none, the owner lists the profiles, reads and saves the desktop grant and reads through tool call", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "none")]);
    const profiles = fieldOf(outcomeOf(await actionOver(engine.target, "client list", {})), "profiles");
    const access = fieldOf(outcomeOf(await actionOver(engine.target, "client access", { principal: desktopPrincipal })), "grant", "entries", "0", "level");
    const read = outcomeOf(await actionOver(engine.target, "tool call", { tool: "whoami", account: "a", input: {} }));
    const saved = fieldOf(await desktopOver(engine.target, [on("a", "read")]), "grant", "entries", "0", "level");
    await engine.stop();
    expect({ profiles: Array.isArray(profiles) ? profiles.length : profiles, access, read: fieldOf(read, "result"), saved, scopes: (await engine.claims()).map(({ scope }) => scope) }).toEqual({
      profiles: entryProfiles.length,
      access: "none",
      read: { id: "a" },
      saved: "read",
      scopes: [ownerScope],
    });
  });

  test("D4: a conversation read live and then from the mirror is GrantDenied once the desktop grant drops to none, with no handoff and no site request", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "read")]);
    const conversation = async () => outcomeOf(await actionOver(engine.target, "catalog call", { tool: "get_conversation", account: "a", input: { id: "c-1" } }));
    const sources = [fieldOf(await conversation(), "observation", "source"), fieldOf(await conversation(), "observation", "source")];
    const handoffs = engine.acquired().length;
    const requests = site.requests().length;
    await desktopOver(engine.target, [on("a", "none")]);
    const reduced = await conversation();
    await engine.stop();
    expect({ sources, reduced, handoffs: engine.acquired().length - handoffs, requests: site.requests().length - requests }).toEqual({ sources: ["live", "mirror"], reduced: "GrantDenied", handoffs: 0, requests: 0 });
  });

  test("D5: a desktop write lies in the desktop scope, the desktop's attempt read of the journal and that of the owner name the desktop as its writer, and a profile finds no such attempt", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "readWrite")]);
    await granted(engine.target, ["default"]);
    const attemptId = String(fieldOf(outcomeOf(await actionOver(engine.target, "catalog call", { tool: "send_message", account: "a", input: message, intentId: "k1" })), "attemptId"));
    const owner = outcomeOf(await actionOver(engine.target, "attempt show", { attemptId }));
    const profile = (await (await engine.stdio("default")).callTool({ name: "ownmcp_attempt_show", arguments: { attemptId } })).structuredContent;
    await engine.stop();
    const scopes = (await engine.claims()).map(({ scope }) => scope);
    const shown = await shownAsDesktop(engine.root, attemptId);
    const named = (attempt: unknown) => [fieldOf(attempt, "state"), fieldOf(attempt, "principal"), fieldOf(attempt, "receipt")];
    expect({ scopes, owner: named(owner), profile, shown: named(shown) }).toEqual({
      scopes: [desktopScope],
      owner: ["committed", { entry: "desktop" }, attemptId],
      profile: { state: "absent" },
      shown: ["committed", { entry: "desktop" }, attemptId],
    });
  });

  test("D6: principal, profile or scope at the top of a raw catalog call is InputInvalid at its own path from the engine's decoder, with no claim", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "read")]);
    const read = { tool: "whoami", account: "a", input: {} };
    const claimed = { principal: { entry: "owner" }, profile: "default", scope: ownerScope };
    const refusals = [];
    for (const [field, value] of Object.entries(claimed)) refusals.push(refusalOf(await exitOver(engine.target, { ...read, [field]: value })));
    const refusedClaims = (await engine.claims()).length;
    const control = fieldOf(await exitOver(engine.target, read), "_tag");
    await engine.stop();
    expect({ refusals, refusedClaims, control, scopes: (await engine.claims()).map(({ scope }) => scope) }).toEqual({
      refusals: Object.keys(claimed).map((field) => ["InputInvalid", [`/${field}`]]),
      refusedClaims: 0,
      control: "Success",
      scopes: [desktopScope],
    });
  });

  test("D6b: catalog call without an account is InputInvalid at /account from the engine, and a retry pinned to account a after the grant moved to b is GrantDenied, with no write to b", async () => {
    const accountsSent: Array<string> = [];
    const site = fixtureSite((request) => {
      if (request.operation === "sendMessage") accountsSent.push(request.account);
      return undefined;
    });
    const engine = await started(site, undefined, ["a", "b"]);
    await desktopOver(engine.target, [on("a", "readWrite")], ["a", "b"]);
    const pinned = { tool: "send_message", account: "a", input: message, intentId: "k1" };
    const first = outcomeOf(await actionOver(engine.target, "catalog call", pinned));
    await desktopOver(engine.target, [on("a", "none"), on("b", "readWrite")], ["a", "b"]);
    const retry = outcomeOf(await actionOver(engine.target, "catalog call", pinned));
    const { account: _, ...unpinned } = pinned;
    const unaccounted = refusalOf(await exitOver(engine.target, unpinned));
    await engine.stop();
    expect({ first: fieldOf(first, "result"), retry, unaccounted, accountsSent }).toEqual({ first: { id: "c-1-m2" }, retry: "GrantDenied", unaccounted: ["InputInvalid", ["/account"]], accountsSent: ["a"] });
  });

  test("D6c: catalog list shows nothing without a desktop grant, hides an excepted tool whose call answers as unknown, and shows a tool at level none whose call is GrantDenied", async () => {
    const site = fixtureSite();
    const engine = await started(site);
    const listed = async () => {
      const tools = fieldOf(outcomeOf(await actionOver(engine.target, "catalog list", {})), "tools");
      return Array.isArray(tools) ? tools : [];
    };
    const namesOf = (tools: ReadonlyArray<unknown>) => tools.map((tool) => fieldOf(tool, "name"));
    const call = async () => replyOf(await actionOver(engine.target, "catalog call", { tool: "whoami", account: "a", input: {} }));
    const missing = namesOf(await listed());
    await desktopOver(engine.target, [on("a", "read", ["whoami"])]);
    const excepted = { names: namesOf(await listed()), call: unnamed(await call(), "whoami") };
    await desktopOver(engine.target, [on("a", "none")]);
    const atNone = await listed();
    const whoami = atNone.find((tool) => fieldOf(tool, "name") === "whoami");
    const none = { names: namesOf(atNone), call: fieldOf(await call(), "_tag") };
    await engine.stop();
    const installed = ["whoami", "get_conversation", "read_conversation", "list_conversations", "list_messages", "list_conversation_details", "send_message", "post_message", "send_transport", "read_receipt"];
    expect({ missing, excepted, none, whoami: [fieldOf(whoami, "integration"), fieldOf(whoami, "effect"), fieldOf(whoami, "input", "type")], claims: (await engine.claims()).length }).toEqual({
      missing: [],
      excepted: { names: installed.filter((name) => name !== "whoami"), call: unknownTool },
      none: { names: installed, call: "GrantDenied" },
      whoami: [integration, "read", "object"],
      claims: 0,
    });
  });

  test("D7: the same intent id again answers catalog call with the receipt of a committed write, with AttemptRejected for a refused one and with OutcomeUnknown for a lost one, sends only an unsent one, and only a first success names an attempt id", async () => {
    const replies = new Map([
      ["unreadable", json(201, { account: "a", conversationId: "c-1", token: "t-1" })],
      ["refused", json(409, { applied: false, token: "t-1" })],
      ["lost", json(202, { status: "accepted" })],
    ]);
    const site = fixtureSite((request) => (request.operation === "sendMessage" ? replies.get(String(JSON.parse(request.body ?? "{}").text)) : undefined));
    const engine = await started(site);
    await desktopOver(engine.target, [on("a", "readWrite")]);
    const call = async (text: string) => outcomeOf(await actionOver(engine.target, "catalog call", { tool: "send_message", account: "a", input: { ...message, text }, intentId: text }));
    const twice = async (text: string, between = async () => {}) => {
      const before = site.mutations();
      const first = await call(text);
      await between();
      const again = await call(text);
      return { first, again, sent: site.mutations() - before };
    };
    const pause = (paused: boolean) => Effect.runPromise(SubscriptionRef.set(engine.source, [enrolled("a", paused)]));
    const read = await twice("read");
    const unreadable = await twice("unreadable");
    const refused = await twice("refused");
    const lostReply = await twice("lost");
    await pause(true);
    const paused = await twice("paused", () => pause(false));
    await engine.stop();
    const receipt = (outcome: string) => ({ result: { duplicateOf: expect.any(String), outcome } });
    expect({ read, unreadable, refused, lost: lostReply, paused }).toEqual({
      read: { first: { result: { id: "c-1-m2" }, attemptId: expect.any(String) }, again: receipt("committed"), sent: 1 },
      unreadable: { first: "OutcomeUnknown", again: receipt("committed"), sent: 1 },
      refused: { first: "UpstreamChanged", again: "AttemptRejected", sent: 1 },
      lost: { first: "OutcomeUnknown", again: "OutcomeUnknown", sent: 1 },
      paused: { first: "AccountPaused", again: { result: { id: expect.any(String) }, attemptId: expect.any(String) }, sent: 1 },
    });
  });
});
