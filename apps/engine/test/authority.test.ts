import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import type { Executor } from "@ownmcp/core/executor";
import { Clock, Effect, Option, Result, SubscriptionRef } from "effect";
import { actionOver, callAction, enrolled, entryEngine, entryProfiles, fixtureSite, json, withJournal, withSettings } from "./platform-engine.ts";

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

const started = async (site: ReturnType<typeof fixtureSite>, clock?: Clock.Clock) => {
  const engine = await entryEngine(made, [enrolled("a")], site, clock);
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
  for (const profile of profiles) await callAction(target, "client grant", levelled(profile, "readWrite"));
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
    const ids = [fieldOf(outcomeOf(owner), "attemptId")];
    const reads = [];
    for (const profile of entryProfiles) {
      const client = await engine.stdio(profile);
      ids.push(attemptIdOf(await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "k1" } })));
      reads.push(shown((await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("k1") })).structuredContent));
    }
    const ownerRead = shown(outcomeOf(await actionOver(engine.target, "attempt show", byIntent("k1"))));
    await engine.stop();
    const claims = await engine.claims();
    expect({ mutations: site.mutations(), scopes: claims.map(({ scope }) => scope).sort(), distinct: new Set(ids).size, reads: [ownerRead, ...reads] }).toEqual({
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
    await callAction(engine.target, "client grant", levelled("default", "none"));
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
    const profiles = [];
    for (const profile of entryProfiles) {
      const client = await engine.stdio(profile);
      const id = attemptIdOf(await client.callTool({ name: "send_message", arguments: { ...message, account: "a", intentId: "k1" } }));
      const { principal, receipt } = shown((await client.callTool({ name: "ownmcp_attempt_show", arguments: byIntent("k1") })).structuredContent);
      profiles.push({ principal, own: receipt === id });
    }
    const intended = await engine.cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", "k1"]);
    const handled = await engine.cli(["attempt", "show", "--attemptId", String(ownerId)]);
    await engine.stop();
    const claims = await engine.claims();
    expect({
      owner: owner.exitCode,
      claims: claims.length,
      intended: shown(intended.output),
      handled: shown(handled.output),
      profiles,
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

  test("L2: attempt show with the listed attempt id returns the stored state", async () => {
    const { engine, client, listed } = await lostWithoutIntent();
    const read = (await client.callTool({ name: "ownmcp_attempt_show", arguments: { attemptId: String(fieldOf(listed, "attempts", "0", "attemptId")) } })).structuredContent;
    await engine.stop();
    expect(read).toEqual({ state: "maybe_committed", retry: "check_first", principal: { entry: "stdio", profile: "default" }, settledAt: expect.any(String) });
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
