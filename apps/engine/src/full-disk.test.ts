import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { Executor, SessionReply, SessionRequest } from "@ownmcp.dev/core/executor";
import { unavailable, ready } from "@ownmcp.dev/mirror/credential";
import { Effect, Result } from "effect";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { actionOver, enrolled, enrolmentOf, errorClassOf, fixtureSite, grantOver, json, lockSettings, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, withJournal } from "../test/platform-engine.ts";
import { enrolmentWith, inRegistry, joinedIn, whileHeld } from "../test/registered-accounts.ts";
import { freshSelector, layerAccountRegistry, registryFile } from "./account-registry.ts";
import { AccountRegistry } from "./accounts.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { journalFile, settingsFile } from "./platform.ts";

const account = "a";

const full = (store: string) => ({ _tag: "StorageFull", store, limit: "volume" }) as const;

const fullJournal = full("the device journal");

const unknown = { _tag: "OutcomeUnknown" };

type Moment = readonly [file: "journal" | "mirror", statement: string, time: number];

const askingAt =
  (target: Parameters<typeof actionOver>[0]) =>
  async (name: string, input: unknown): Promise<unknown> => {
    const answer = await actionOver(target, name, input);
    return Result.isSuccess(answer) ? answer.success : answer.failure;
  };

type Special = (request: SessionRequest) => SessionReply | undefined;

type Through = (executor: Executor) => Executor;

const started = async (disk: Disk, special?: Special, options: Parameters<typeof platformAt>[1] = {}, through: Through = (executor) => executor) => {
  const files = { journal: journalFile(disk.root), mirror: mirrorLayout(disk.root).fileOf(account, "g1") };
  let filling: { readonly moment: Moment; seen: number } | undefined;
  const site = fixtureSite(special);
  const executor = through(site.executor);
  const executed = (file: string, text: string) => {
    if (filling === undefined || file !== files[filling.moment[0]] || !text.trimStart().startsWith(filling.moment[1])) return;
    filling.seen += 1;
    if (filling.seen === filling.moment[2]) disk.fill();
  };
  const target = testEndpoint(scratch("full-endpoint"));
  const engine = runDaemon(platformAt(disk.root, { carrier: disk.carrier, executed, ...options }).place, target, undefined, enrolmentOf(sourceWith([enrolled(account)]), scriptedLease(() => Effect.succeed(executor)).lease));
  await engine.announced;
  return { target, site, ask: askingAt(target), stop: engine.stop, fillAt: (moment: Moment) => void (filling = { moment, seen: 0 }), claims: () => withJournal(disk.root, "retained", (journal) => Effect.map(journal.claims, (rows) => rows.map(({ operation, state, outcome }) => [operation, state, outcome]))) };
};

const running = async (disk: Disk, special?: Special, through?: Through) => {
  await seedAccounts(disk.root, [account]);
  return started(disk, special, {}, through);
};

const transaction = "BEGIN IMMEDIATE";

const live = (id: string) => ({ result: { id }, observation: expect.objectContaining({ source: "live" }) });

describe("a disk that gets full during a read", () => {
  test.each<readonly [string, Moment, unknown, Array<string>]>([
    ["before the call is claimed", ["journal", transaction, 1], fullJournal, []],
    ["before the claim is handed over", ["journal", transaction, 2], fullJournal, []],
    ["before the request is counted", ["journal", transaction, 3], fullJournal, []],
    ["after the request", ["journal", transaction, 4], fullJournal, ["session"]],
  ])("%s, and the same read answers once there is space", (_, moment, answer, requests) =>
    onDisk("full-read", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk);
      const read = () => ask("tool call", { tool: "whoami", account, input: {} });
      fillAt(moment);
      const refused = await read();
      const sent = site.requests();
      disk.free();
      const after = await read();
      await stop();
      expect({ refused, sent, after, later: site.requests().slice(sent.length) }).toEqual({ refused: answer, sent: requests, after: live(account), later: ["session"] });
    }));

  test.each<readonly [string, string, unknown, Moment, Special]>([
    ["between its two requests", "read_conversation", { with: "Pat" }, ["journal", transaction, 4], ({ operation }) => (operation === "findConversation" ? json(200, { account, match: { id: "c-1" } }) : undefined)],
    ["after the site asked for a pause", "whoami", {}, ["journal", "INSERT INTO cooldown", 1], () => ({ status: 429, headers: {}, body: "" })],
  ])("%s, names the full disk after one request", (_, tool, input, moment, special) =>
    onDisk("full-between", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk, special);
      fillAt(moment);
      const answer = await ask("tool call", { tool, account, input });
      disk.free();
      await stop();
      expect({ answer, sent: site.requests().length }).toEqual({ answer: fullJournal, sent: 1 });
    }));

  test("while its answer is stored for later, still answers", () =>
    onDisk("full-stored", async (disk) => {
      const { site, ask, stop, fillAt } = await running(disk);
      fillAt(["mirror", "INSERT INTO entity", 1]);
      const answer = await ask("tool call", { tool: "get_conversation", account, input: { id: "c-1" } });
      disk.free();
      await stop();
      expect({ answer, sent: site.requests() }).toEqual({ answer: { result: expect.objectContaining({ id: "c-1" }), observation: expect.objectContaining({ source: "live" }) }, sent: ["getConversation"] });
    }));
});

const sentOnce = { claims: [["sendMessage", "settled", "committed"]], later: [{ result: { id: "c-1-m2" }, attemptId: expect.any(String) }, { result: { duplicateOf: expect.any(String), outcome: "committed" } }], messages: 1 };

const neverKnown = { claims: [["sendMessage", "dispatched", null]], later: [unknown, unknown], messages: 1 };

describe("a disk that gets full during a write", () => {
  test.each<readonly [string, Moment, { readonly refused: unknown; readonly messages: number; readonly read: Array<string> }, typeof sentOnce | typeof neverKnown, SessionReply | undefined]>([
    ["before the call is claimed", ["journal", transaction, 1], { refused: fullJournal, messages: 0, read: [] }, sentOnce, undefined],
    ["before the first read is counted", ["journal", transaction, 2], { refused: fullJournal, messages: 0, read: [] }, sentOnce, undefined],
    ["before the second read is counted", ["journal", transaction, 3], { refused: fullJournal, messages: 0, read: ["liveConversation"] }, sentOnce, undefined],
    ["before the claim of a call whose first read failed is released", ["journal", transaction, 3], { refused: fullJournal, messages: 0, read: ["liveConversation"] }, sentOnce, json(500, {})],
    ["before the message is handed over", ["journal", transaction, 4], { refused: fullJournal, messages: 0, read: ["liveConversation", "composeToken"] }, sentOnce, undefined],
    ["after the message left", ["journal", transaction, 5], { refused: unknown, messages: 1, read: ["liveConversation", "composeToken"] }, neverKnown, undefined],
  ])("%s, answers alike on a second try, and the message leaves once under its intent", (_, moment, refused, outcome, firstReply) =>
    onDisk("full-write", async (disk) => {
      let replies = 0;
      const { site, ask, stop, fillAt, claims } = await running(disk, ({ operation }) => (operation !== "session" && replies++ === 0 ? firstReply : undefined));
      const send = () => ask("tool call", { tool: "send_message", account, input: { conversation: "c-1", text: "hi" }, intentId: "i-1" });
      fillAt(moment);
      const [first, second] = [await send(), await send()];
      const whileFull = { messages: site.mutations(), read: site.requests().filter((operation) => operation !== "sendMessage") };
      disk.free();
      const later = [await send(), await send()];
      await stop();
      expect({ first, second, whileFull, claims: await claims(), later, messages: site.mutations() }).toEqual({ first: refused.refused, second: refused.refused, whileFull: { messages: refused.messages, read: refused.read }, ...outcome });
    }));

  test("names the full disk to an assistant", () =>
    onDisk("full-assistant", async (disk) => {
      const { target, site, stop } = await running(disk);
      await grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, [account]);
      const client = await mcpAt(target, "default");
      disk.fill();
      const reply = await client.called("send_message", { account, conversation: "c-1", text: "hi", intentId: "i-1" });
      disk.free();
      client.close();
      await stop();
      expect({ error: errorClassOf(reply), sent: site.requests() }).toEqual({ error: "StorageFull", sent: [] });
    }));
});

describe("a change of the settings that cannot be saved", () => {
  const rule = { zone: "Etc/UTC", weekdays: ["monday"], start: "09:00", end: "17:00", interval: 1, anchor: "2027-01-04" };

  const changes: ReadonlyArray<readonly [string, string, object]> = [
    ["limit set", "limit show", { key: "day", limit: 5 }],
    ["schedule set", "schedule show", { rules: [{ rule }] }],
    ["schedule off", "schedule show", {}],
  ];

  const hindrances: ReadonlyArray<readonly [string, unknown, (disk: Disk) => () => void]> = [
    ["on a full disk", full("the settings store"), (disk) => (disk.fill(), disk.free)],
    ["while another process holds the file", { _tag: "NotSaved" }, (disk) => lockSettings(disk.root)],
  ];

  test.each(hindrances.flatMap(([where, answer, hinder]) => changes.map(([action, show, change]) => [action, where, answer, hinder, show, change] as const)))("%s, %s, says why, changes nothing and works afterwards", (action, _, answer, hinder, show, change) =>
    onDisk("full-settings", async (disk) => {
      const { site, ask, stop } = await running(disk);
      const shown = async () => JSON.parse(JSON.stringify({ ...Object(await ask(show, { account })), from: null, until: null }));
      const revision = async () => {
        const { limits, revision } = await shown();
        return revision ?? limits.find(({ key }: { readonly key: string }) => key === "day").configured.revision;
      };
      if (action === "schedule off") await ask("schedule set", { account, rules: [{ rule }], on: true, expectedRevision: await revision() });
      const before = await shown();
      const request = { account, ...change, expectedRevision: await revision() };
      const release = hinder(disk);
      const refused = await ask(action, request);
      release();
      const kept = await shown();
      const after = await ask(action, request);
      await stop();
      expect({ refused, kept, after, sent: site.requests() }).toEqual({ refused: answer, kept: before, after: expect.objectContaining({ status: "applied" }), sent: [] });
    }));
});

const calls = {
  write: { tool: "send_message", account, input: { conversation: "c-1", text: "hi" }, intentId: "i-1" },
  read: { tool: "get_conversation", account, input: { id: "c-1" } },
};

const outcomeOf = (answer: unknown) => (typeof answer === "object" && answer !== null && "_tag" in answer ? answer._tag : "answered");

type Pause = 429 | 999;

const asked = { write: "sendMessage", read: "getConversation" };

const fullAtWrite = (kind: keyof typeof calls, count: number, pause: Pause | undefined) =>
  onDisk("full-sweep", async (disk) => {
    let paused = false;
    const { site, ask, stop, claims } = await running(disk, ({ operation }) => {
      if (pause === undefined || paused || operation !== asked[kind]) return undefined;
      paused = true;
      return { status: pause, headers: {}, body: "" };
    });
    const call = async () => outcomeOf(await ask("tool call", calls[kind]));
    disk.fillAtWrite(count);
    const answer = await call();
    const sent = { messages: site.mutations(), requests: site.requests().length };
    disk.free();
    const journal = (await claims()).map(([, state, outcome]) => outcome ?? state);
    const again = await call();
    await stop();
    return { met: disk.met(), step: { count, answer, sent, journal, again, messages: site.mutations(), later: site.requests().length - sent.requests } };
  });

const swept = async (kind: keyof typeof calls, pause?: Pause) => {
  const steps = [];
  for (let count = 1; ; count += 1) {
    const { met, step } = await fullAtWrite(kind, count, pause);
    if (!met) {
      console.log(`The disk got full at ${steps.length} writes of a ${kind}${pause === undefined ? "" : ` that the site answers with ${pause}`}, and ${step.answer} is its answer with space:`);
      for (const { count, answer, sent, journal, again, later } of steps) console.log(`  write ${count}: ${answer} after ${sent.requests} requests and ${sent.messages} messages, journal ${journal.join(" ") || "empty"}, then ${again} with ${later} more requests`);
      return { steps, named: steps.filter(({ answer }) => answer === "StorageFull").length, spared: step };
    }
    steps.push(step);
  }
};

const mayHaveLeft = new Set<unknown>(["dispatched", "maybe_committed"]);

const left = new Set<unknown>([...mayHaveLeft, "committed"]);

const pauses = [["a 429", 429], ["a 999", 999]] as const;

describe("a disk that gets full at any write", () => {
  test("of a message never answers StorageFull beside a message that may have left, and one message leaves in all", async () => {
    const { steps, named } = await swept("write");
    const holds = ({ answer, sent, journal, messages }: (typeof steps)[number]) => {
      if (messages !== 1) return false;
      if (answer === "StorageFull") return sent.messages === 0 && !journal.some((state) => mayHaveLeft.has(state));
      return sent.messages === 0 || (journal.length > 0 && journal.every((state) => left.has(state)));
    };
    expect(steps.filter((step) => !holds(step))).toEqual([]);
    expect(named).toBeGreaterThan(0);
  }, 300_000);

  test("of a read answers StorageFull or the result, and the same read answers once there is space", async () => {
    const { steps, named } = await swept("read");
    const holds = ({ answer, again, messages }: (typeof steps)[number]) => messages === 0 && again === "answered" && (answer === "StorageFull" || answer === "answered");
    expect(steps.filter((step) => !holds(step))).toEqual([]);
    expect(named).toBeGreaterThan(0);
  }, 300_000);

  test.each(pauses)("of a message that the site answers with %s never answers StorageFull beside a message that may have left, and one message leaves in all", async (_, pause) => {
    const { steps, named, spared } = await swept("write", pause);
    const holds = ({ answer, sent, journal, messages }: (typeof steps)[number]) => {
      if (messages !== 1) return false;
      if (answer === "StorageFull") return sent.messages === 0 && !journal.some((state) => mayHaveLeft.has(state));
      return sent.messages === 1 && journal.length === 1 && (answer === "OutcomeUnknown" || answer === spared.answer);
    };
    expect(steps.filter((step) => !holds(step))).toEqual([]);
    expect(named).toBeGreaterThan(0);
    expect(steps.some(({ answer, sent }) => answer === "OutcomeUnknown" && sent.messages === 1)).toBe(true);
  }, 300_000);

  test.each(pauses)("of a read that the site answers with %s answers StorageFull or the pause, and a pause that was answered holds the next read back", async (_, pause) => {
    const { steps, named, spared } = await swept("read", pause);
    const holds = ({ answer, sent, later, messages }: (typeof steps)[number]) => messages === 0 && sent.requests <= 1 && (answer === "StorageFull" || (answer === spared.answer && later === 0));
    expect([...steps, spared].filter((step) => !holds(step))).toEqual([]);
    expect(named).toBeGreaterThan(0);
    expect(steps.some(({ answer, sent }) => answer === "StorageFull" && sent.requests === 1)).toBe(true);
  }, 300_000);
});

type Place = { readonly kind: keyof typeof calls; readonly operation: string; readonly side: "before" | "after" };

const places: ReadonlyArray<readonly [string, Place]> = [
  ["a message whose token is on the way", { kind: "write", operation: "composeToken", side: "after" }],
  ["a message that is handed over and has not left", { kind: "write", operation: "sendMessage", side: "before" }],
  ["a message that left", { kind: "write", operation: "sendMessage", side: "after" }],
  ["a read whose reply is on the way", { kind: "read", operation: "getConversation", side: "after" }],
];

const others = { write: { ...calls.write, input: { conversation: "c-2", text: "yo" }, intentId: "i-2" }, read: { ...calls.read, input: { id: "c-2" } } };

const isOther = ({ url }: SessionRequest) => url.includes("/c-2");

const pausing = [["read", 429], ["read", 999], ["write", 429]] as const;

const endings = ["the paused call ends first", "the paused call ends last"] as const;

const gate = () => {
  const [reached, opened] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  return { wait: Effect.promise(() => (reached.resolve(), opened.promise)), reached: reached.promise, open: opened.resolve };
};

const fullBesidePause = (count: number, place: Place, [kind, pause]: (typeof pausing)[number], ending: (typeof endings)[number]) =>
  onDisk("full-pause", async (disk) => {
    const messages = { held: 0, paused: 0 };
    const [held, paused] = [gate(), gate()];
    let met = false;
    const isPaused = (request: SessionRequest) => isOther(request) && request.operation === asked[kind];
    const isHeld = ({ operation }: SessionRequest) => {
      if (met || operation !== place.operation) return false;
      return (met = true);
    };
    const special: Special = (request) => {
      if (request.operation === "sendMessage") messages[isOther(request) ? "paused" : "held"] += 1;
      if (!isPaused(request)) return undefined;
      disk.fillAtWrite(count);
      return { status: pause, headers: {}, body: "" };
    };
    const holding = <E, R>(send: (request: SessionRequest) => Effect.Effect<SessionReply, E, R>) => (request: SessionRequest) => {
      const sent = Effect.andThen(request.unpaused ?? Effect.void, send(request));
      if (isPaused(request) && ending === "the paused call ends last") return Effect.tap(sent, () => paused.wait);
      if (!isHeld(request)) return sent;
      return place.side === "before" ? Effect.andThen(held.wait, sent) : Effect.tap(sent, () => held.wait);
    };
    const { site, ask, stop, claims } = await running(disk, special, (executor) => ({ ...executor, read: holding(executor.read), write: holding(executor.write) }));
    const call = async (request: object) => outcomeOf(await ask("tool call", request));
    const first = call(calls[place.kind]);
    await held.reached;
    const second = call(others[kind]);
    await Promise.race([second, paused.reached]);
    const before = site.requests().length;
    held.open();
    const answer = await first;
    paused.open();
    const answers = { held: answer, paused: await second };
    const sent = { ...messages };
    const later = site.requests().length - before;
    disk.free();
    const journal = (await claims()).map(([, state, outcome]) => outcome ?? state);
    await call(calls[place.kind]);
    await stop();
    return { met: disk.met(), step: { count, kind, pause, ending, answers, sent, later, journal, messages: messages.held } };
  });

describe("a call that runs while another call meets a pause of the site and the disk gets full", () => {
  test.each(places)("%s: neither call answers StorageFull beside a message that may have left, a saved pause stops the running call, and its message leaves at most once", async (_, place) => {
    const steps: Array<Awaited<ReturnType<typeof fullBesidePause>>["step"]> = [];
    for (const other of pausing) {
      for (const ending of endings) {
        for (let count = 1; ; count += 1) {
          const { met, step } = await fullBesidePause(count, place, other, ending);
          if (!met) break;
          steps.push(step);
        }
      }
    }
    for (const { count, kind, pause, ending, answers, sent, later, journal } of steps) console.log(`  a ${kind} meets ${pause}, ${ending}, write ${count}: running ${answers.held} with ${sent.held} messages, paused ${answers.paused} with ${sent.paused}, ${later} more requests, journal ${journal.join(" ")}`);
    const isTrue = (answer: unknown, messages: number, state: unknown) => answer !== "StorageFull" || (messages === 0 && !mayHaveLeft.has(state));
    const holds = ({ count, kind, answers, sent, later, journal, messages }: (typeof steps)[number]) =>
      messages <= 1 && (count === 1 || later === 0) && (place.kind === "read" || isTrue(answers.held, sent.held, journal[0])) && (kind === "read" || isTrue(answers.paused, sent.paused, journal[1]));
    expect(steps.filter((step) => !holds(step))).toEqual([]);
    expect(steps.some(({ answers }) => answers.paused === "StorageFull")).toBe(true);
  }, 300_000);
});

test("a read whose disk gets full after its request counts once against the limit of the day, in this run and in the next", () =>
  onDisk("full-counted", async (disk) => {
    let filling = true;
    const first = await running(disk, () => {
      if (filling) disk.fill();
      filling = false;
      return undefined;
    });
    const shown = Object(await first.ask("limit show", { account }));
    const day = shown.limits.find(({ key }: { readonly key: string }) => key === "day");
    await first.ask("limit set", { account, key: "day", limit: 2, expectedRevision: day.configured.revision });
    const read = async ({ ask }: typeof first) => outcomeOf(await ask("tool call", { tool: "whoami", account, input: {} }));
    const refused = await read(first);
    disk.free();
    const later = [await read(first), await read(first)];
    await first.stop();
    const next = await started(disk);
    const restarted = await read(next);
    await next.stop();
    expect({ refused, later, restarted, sent: [first.site.requests(), next.site.requests()] }).toEqual({ refused: "StorageFull", later: ["answered", "RateLimited"], restarted: "RateLimited", sent: [["session", "session"], []] });
  }));

const fullRegister = full("the account register");

const receipt = { result: { duplicateOf: expect.any(String), outcome: "committed" } };

describe("an engine that starts again on the disk that got full", () => {
  test.each<readonly [string, "leaves" | "is recorded", unknown, Array<string | null>]>([
    ["right after a message left", "leaves", unknown, ["sendMessage", "dispatched", "maybe_committed"]],
    ["after its receipt was written", "is recorded", receipt, ["sendMessage", "settled", "committed"]],
  ])("%s, sends nothing again, and answers what the journal knows once there is space", (_, moment, known, claim) =>
    onDisk("full-restart", async (disk) => {
      const first = await running(disk, ({ operation }) => {
        if (moment === "leaves" && operation === "sendMessage") disk.fill();
        return undefined;
      });
      const send = ({ ask }: typeof first) => ask("tool call", calls.write);
      await send(first);
      if (moment === "is recorded") disk.fill();
      await first.stop();
      disk.free();
      disk.fill();
      const next = await started(disk);
      const refused = await send(next);
      disk.free();
      const later = await send(next);
      await next.stop();
      expect({ refused, later, claims: await next.claims(), messages: [first.site.mutations(), next.site.mutations()], requests: next.site.requests() }).toEqual({ refused: fullRegister, later: known, claims: [claim], messages: [1, 0], requests: [] });
    }));
});

const storesIn = (root: string) => ({ "the account register": mirrorLayout(root).fence, "the device journal": journalFile(root), "the settings store": settingsFile(root), "the mirror": mirrorLayout(root).fileOf(account, "g1") });

const asideOf = (file: string) => `${file}.aside`;

type Hindered = { readonly options?: Parameters<typeof platformAt>[1]; readonly release: () => void };

const unreadable = (file: string): Hindered => {
  fs.chmodSync(file, 0);
  return { release: () => {} };
};

const locked = ({ root }: Disk): Hindered => {
  let closed = true;
  const keyring = Effect.sync(() => (closed ? unavailable("ItemLocked") : ready));
  return { options: { credentials: { ...fileCredentials(root), keyring }, unavailable: () => closed }, release: () => void (closed = false) };
};

const replacedBy = (file: string, put: (file: string) => void): Hindered => {
  fs.renameSync(file, asideOf(file));
  put(file);
  return { release: () => {} };
};

const filledBy = (disk: Disk, refusal?: "SQLITE_CANTOPEN"): Hindered => {
  disk.fill(refusal);
  return { release: disk.free };
};

const lostStores = ["the account register", "the device journal", "the settings store"] as const;

type StartCause = readonly [string, (disk: Disk, file: string) => Hindered];

const startCauses: ReadonlyArray<StartCause> = [
  ["had no entry left", (disk) => filledBy(disk, "SQLITE_CANTOPEN")],
  ["had a full disk", (disk) => filledBy(disk)],
  ["had a locked keyring", locked],
  ["found a folder in its place", (_, file) => replacedBy(file, fs.mkdirSync)],
  ["found a dead link in its place", (_, file) => replacedBy(file, (at) => fs.symlinkSync(`${at}.nowhere`, at))],
];

type Engine = Awaited<ReturnType<typeof started>>;

const dayOf = async ({ ask }: Engine) => {
  const { limits } = Object(await ask("limit show", { account }));
  return limits?.find(({ key }: { readonly key: string }) => key === "day").configured;
};

const stopped = async (disk: Disk) => {
  await inRegistry(disk.root, (registry) => registry.enrol(freshSelector(), "site", "one"));
  const first = await running(disk);
  await first.ask("tool call", calls.write);
  const { revision } = await dayOf(first);
  await first.ask("limit set", { account, key: "day", limit: 50, expectedRevision: revision });
  const day = await dayOf(first);
  await first.stop();
  return { day, messages: first.site.mutations() };
};

const round = async ({ ask }: Engine, day: { readonly limit: number; readonly revision: string }) => {
  const action = async (name: string, input: object) => outcomeOf(await ask(name, input));
  return {
    call: await action("tool call", calls.write),
    "the settings store": await action("limit set", { account, key: "day", limit: day.limit, expectedRevision: day.revision }),
    "the device journal": await action("attempt list", { tool: "send_message", account }),
    "the account register": await action("storage show", {}),
  };
};

const filesIn = (root: string) => Object.fromEntries(Object.entries(storesIn(root)).map(([name, file]) => [name, fs.lstatSync(file, { throwIfNoEntry: false })?.ino]));

describe("a store whose file the start did not open", () => {
  const lost = "%s, gone after a start that %s, is not created again, no second message leaves, and all works again once the file is back";

  const answersBack = (store: (typeof lostStores)[number], _: string, hinder: StartCause[1]) =>
    onDisk("lost-store", async (disk) => {
      const { day, messages } = await stopped(disk);
      const before = filesIn(disk.root);
      const file = storesIn(disk.root)[store];
      const { options, release } = hinder(disk, file);
      const next = await started(disk, undefined, options);
      if (fs.existsSync(asideOf(file))) fs.rmSync(file, { recursive: true });
      else fs.renameSync(file, asideOf(file));
      release();
      const gone = [await round(next, day), await round(next, day)];
      const whileGone = filesIn(disk.root);
      if (fs.existsSync(file)) fs.rmSync(file, { recursive: true });
      fs.chmodSync(asideOf(file), 0o600);
      fs.renameSync(asideOf(file), file);
      const back = await next.ask("tool call", calls.write);
      const kept = await dayOf(next);
      await next.stop();
      expect({ gone: gone.map((answers) => [answers.call, answers[store]]), whileGone, back, kept, messages: messages + next.site.mutations() }).toEqual({ gone: [["StoreMissing", "StoreMissing"], ["StoreMissing", "StoreMissing"]], whileGone: { ...before, [store]: undefined }, back: receipt, kept: day, messages: 1 });
    });

  const rowsOf = (causes: ReadonlyArray<StartCause>) => lostStores.flatMap((store) => causes.map(([cause, hinder]) => [store, cause, hinder] as const));

  test.each(rowsOf(startCauses))(lost, answersBack);

  test.skipIf(process.platform === "win32").each(rowsOf([["could not read it", (_, file) => unreadable(file)]]))(lost, answersBack);

  test.skipIf(process.platform === "win32").each(lostStores)("%s, unreadable and still there, keeps its answer and its file", (store) =>
    onDisk("kept-store", async (disk) => {
      const { day, messages } = await stopped(disk);
      const before = filesIn(disk.root);
      const { options } = unreadable(storesIn(disk.root)[store]);
      const next = await started(disk, undefined, options);
      const [first, second] = [await round(next, day), await round(next, day)];
      await next.stop();
      expect({ call: first.call, own: first[store], second, files: filesIn(disk.root), messages: messages + next.site.mutations() }).toEqual({ call: "StoreLocked", own: "StoreLocked", second: first, files: before, messages: 1 });
    }));
});

const fullList = full("the list of accounts");

const overRegistry = async (root: string, options: Parameters<typeof platformAt>[1]) => {
  const site = fixtureSite();
  const target = testEndpoint(scratch("full-accounts-endpoint"));
  const engine = runDaemon(platformAt(root, options).place, target, undefined, enrolmentWith(scriptedLease(() => Effect.succeed(site.executor)).lease));
  await engine.announced;
  return { target, site, ask: askingAt(target), stop: engine.stop };
};

const statesIn = async (ask: ReturnType<typeof askingAt>) => {
  const listed = await ask("account list", {});
  return typeof listed === "object" && listed !== null && "accounts" in listed && Array.isArray(listed.accounts) ? listed.accounts.map(({ state }) => state) : listed;
};

describe("an account on a full disk", () => {
  test("a pause that cannot be saved says that the account still runs, a resume says only that the disk is full, and both work once there is space", () =>
    onDisk("full-pause", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      const { site, ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier });
      disk.fill();
      const pause = [await ask("account pause", { account: named }), await statesIn(ask), await ask("tool call", { tool: "whoami", account: named, input: {} }), site.requests().length];
      disk.free();
      const paused = await ask("account pause", { account: named });
      disk.fill();
      const resume = [await ask("account resume", { account: named }), await statesIn(ask)];
      disk.free();
      const resumed = await ask("account resume", { account: named });
      await stop();
      expect({ pause, paused, resume, resumed }).toEqual({ pause: [{ ...fullList, accountRuns: true }, ["active"], fullJournal, 0], paused: { account: named, state: "paused" }, resume: [fullList, ["paused"]], resumed: { account: named, state: "active" } });
    }));

  test("a pause and a resume that another process keeps from the disk change nothing, only the pause of a running account says that it runs, and both work once it is gone", async () => {
    const root = scratch("held-pause");
    const [named = ""] = await joinedIn(root, 1);
    const { ask, stop } = await overRegistry(root, {});
    const pause = await whileHeld(root, async () => [await ask("account pause", { account: named }), await statesIn(ask)]);
    const paused = await ask("account pause", { account: named });
    const resume = await whileHeld(root, async () => [await ask("account pause", { account: named }), await ask("account resume", { account: named }), await statesIn(ask)]);
    const resumed = await ask("account resume", { account: named });
    await stop();
    expect({ pause, paused, resume, resumed }).toEqual({ pause: [{ _tag: "NotSaved", accountRuns: true }, ["active"]], paused: { account: named, state: "paused" }, resume: [{ _tag: "NotSaved" }, { _tag: "NotSaved" }, ["paused"]], resumed: { account: named, state: "active" } });
  }, 120_000);

  test("a disconnect that cannot be saved leaves the account as it is, and works once there is space", () =>
    onDisk("full-leave", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      const { ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier });
      const read = async () => outcomeOf(await ask("tool call", { tool: "whoami", account: named, input: {} }));
      disk.fill();
      const refused = [await ask("account disconnect", { account: named }), await statesIn(ask), await read()];
      disk.free();
      const kept = [await statesIn(ask), await read()];
      const left = [await ask("account disconnect", { account: named }), await statesIn(ask)];
      await stop();
      expect({ refused, kept, left }).toEqual({ refused: [fullList, ["active"], "StorageFull"], kept: [["active"], "answered"], left: [{ account: named, state: "disconnected" }, ["disconnected"]] });
    }));

  test("a disconnect that another process keeps from the disk leaves the account as it is, and works once it is gone", async () => {
    const root = scratch("held-leave");
    const [named = ""] = await joinedIn(root, 1);
    const { ask, stop } = await overRegistry(root, {});
    const read = async () => outcomeOf(await ask("tool call", { tool: "whoami", account: named, input: {} }));
    const refused = await whileHeld(root, async () => [await ask("account disconnect", { account: named }), await statesIn(ask), await read()]);
    const left = [await ask("account disconnect", { account: named }), await statesIn(ask)];
    await stop();
    expect({ refused, left }).toEqual({ refused: [{ _tag: "NotSaved" }, ["active"], "answered"], left: [{ account: named, state: "disconnected" }, ["disconnected"]] });
  }, 120_000);

  const joining = (root: string, refusing: (refused: () => Promise<unknown>) => Promise<unknown>) =>
    inRegistry(root, (registry) =>
      Effect.promise(async () => {
        const [first, second] = [freshSelector(), freshSelector()];
        const joined = (named: string) => Effect.runPromise(Effect.catch(registry.enrol(named, "site", "several"), Effect.succeed));
        const rows = async () => (await Effect.runPromise(registry.known)).map((row) => row.account);
        await joined(first);
        const refused = await refusing(() => joined(second));
        const kept = (await rows()).length;
        const done = await joined(second);
        return { refused, kept, done: done._tag, rows: (await rows()).length };
      }),
    );

  test("a new account on a full disk is not saved, and joins once there is space", () =>
    onDisk("full-join", async (disk) => {
      const seen = await joining(disk.root, async (join) => {
        disk.fill();
        const refused = await join();
        disk.free();
        return refused;
      });
      expect(seen).toEqual({ refused: fullList, kept: 1, done: "Done", rows: 2 });
    }));

  test("a new account that another process keeps from the disk is not saved, and joins once it is gone", async () => {
    const root = scratch("held-join");
    expect(await joining(root, (join) => whileHeld(root, join))).toEqual({ refused: { _tag: "NotSaved" }, kept: 1, done: "Done", rows: 2 });
  }, 120_000);

  test("a registry that a full disk keeps from its first start holds no account, and takes one once there is space", () =>
    onDisk("full-first", async (disk) => {
      disk.fill();
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const registry = yield* AccountRegistry;
              const join = Effect.catch(registry.enrol(freshSelector(), "site", "one"), Effect.succeed);
              const refused = [yield* Effect.flip(registry.known), yield* join];
              disk.free();
              return { refused, before: yield* registry.known, joined: (yield* join)._tag, after: (yield* registry.known).length };
            }),
            layerAccountRegistry(disk.root),
          ),
        ),
      );
      expect(seen).toEqual({ refused: [fullList, fullList], before: [], joined: "Done", after: 1 });
    }));
});

test("a list of accounts that is gone after a start on a full disk is not created again, and answers once it is back", () =>
  onDisk("lost-list", async (disk) => {
    const file = registryFile(disk.root);
    await inRegistry(disk.root, (registry) => registry.enrol(freshSelector(), "site", "one"));
    disk.fill();
    const seen = await inRegistry(disk.root, (registry) =>
      Effect.gen(function* () {
        const known = Effect.match(registry.known, { onFailure: ({ _tag }) => _tag, onSuccess: (rows) => `${rows.length} accounts` });
        const refused = yield* known;
        yield* Effect.sync(() => {
          fs.renameSync(file, asideOf(file));
          disk.free();
        });
        const gone = [yield* known, yield* registry.enrol(freshSelector(), "site", "one"), yield* known, fs.existsSync(file)];
        yield* Effect.sync(() => fs.renameSync(asideOf(file), file));
        return { refused, gone, back: yield* known };
      }),
    );
    expect(seen).toEqual({ refused: "StorageFull", gone: ["StoreMissing", { _tag: "Unclear" }, "StoreMissing", false], back: "1 accounts" });
  }));

test("a registry that failed at the start answers at once while another process holds it, and answers its accounts once it is gone", () =>
  onDisk("held-later", async (disk) => {
    const [named = ""] = await joinedIn(disk.root, 1);
    disk.fill();
    await inRegistry(disk.root, (registry) =>
      Effect.promise(async () => {
        const known = () => Effect.runPromise(Effect.match(registry.known, { onFailure: ({ _tag }) => _tag, onSuccess: (rows) => rows.map((row) => row.account) }));
        disk.free();
        const waits: Array<number> = [];
        const held = await whileHeld(
          disk.root,
          async () => {
            const answers = [];
            for (let time = 0; time < 3; time += 1) {
              const asked = performance.now();
              answers.push(await known());
              waits.push(performance.now() - asked);
            }
            return answers;
          },
          true,
        );
        expect({ held, after: await known() }).toEqual({ held: ["StoreRefused", "StoreRefused", "StoreRefused"], after: [named] });
        expect(Math.max(...waits)).toBeLessThan(2_000);
      }),
    );
  }), 60_000);

const actions: ReadonlyArray<readonly [string, (named: string) => object, unknown]> = [
  ["account list", () => ({}), { accounts: [expect.objectContaining({ state: "active" })] }],
  ["account pause", (named) => ({ account: named }), expect.objectContaining({ state: "paused" })],
  ["tool call", (named) => ({ tool: "whoami", account: named, input: {} }), expect.objectContaining({ observation: expect.anything() })],
  ["limit show", (named) => ({ account: named }), expect.objectContaining({ limits: expect.any(Array) })],
  ["attempt list", (named) => ({ tool: "send_message", account: named }), { attempts: [] }],
  ["attempt show", (named) => ({ tool: "send_message", account: named, intentId: "i-1" }), { state: "absent" }],
  ["activity writes", (named) => ({ account: named }), { writes: [], cursor: null, registrations: [] }],
  ["catalog list", () => ({}), { tools: expect.any(Array) }],
  ["storage show", () => ({}), expect.objectContaining({ accounts: [expect.anything()] })],
];

describe("an engine that starts on a full disk", () => {
  test.each(actions)("answers StorageFull to %s, and the same action works in the same run once there is space", (action, input, right) =>
    onDisk("full-engine", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      disk.fill();
      const { site, ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier });
      const refused = await ask(action, input(named));
      const sent = site.requests().length;
      disk.free();
      const after = await ask(action, input(named));
      await stop();
      expect({ refused, sent, after }).toEqual({ refused: expect.objectContaining({ _tag: "StorageFull", limit: "volume" }), sent: 0, after: right });
    }));

  test("with no entry left names the full disk to every action, and each works in the same run once there is space", () =>
    onDisk("full-entries", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      await (await overRegistry(disk.root, { carrier: disk.carrier })).stop();
      disk.fill("SQLITE_CANTOPEN");
      const { site, ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier });
      const opening = actions.filter(([action]) => action !== "account pause").toReversed();
      const all = async () => {
        const answers = [];
        for (const [action, input] of opening) answers.push(await ask(action, input(named)));
        return answers;
      };
      const refused = await all();
      const sent = site.requests().length;
      disk.free();
      const after = await all();
      await stop();
      expect({ refused, sent, after }).toEqual({ refused: opening.map(() => expect.objectContaining({ _tag: "StorageFull", limit: "volume" })), sent: 0, after: opening.map(([, , right]) => right) });
    }));

  test("lists the tools of its accounts to an assistant again once there is space", () =>
    onDisk("full-listed", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      const before = await overRegistry(disk.root, { carrier: disk.carrier });
      await grantOver(before.target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, [named]);
      await before.stop();
      disk.fill();
      const { target, ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier });
      const client = await mcpAt(target, "default");
      const whileFull = await client.listed();
      disk.free();
      await ask("account list", {});
      while (!(await client.listed()).includes("whoami")) await Bun.sleep(20);
      const answer = await client.called("whoami", { account: named });
      client.close();
      await stop();
      expect({ whileFull: whileFull.includes("whoami"), answer: answer.result?.["structuredContent"] }).toEqual({ whileFull: false, answer: { id: named } });
    }));
});

describe("an unlock on a full disk", () => {
  test.each([["byte", undefined], ["entry", "SQLITE_CANTOPEN"]] as const)("with no %s left answers StorageFull with no request, and the next call works once there is space", (_, refusal) =>
    onDisk("full-unlock", async (disk) => {
      const [named = ""] = await joinedIn(disk.root, 1);
      let locked = true;
      const credentials = { ...fileCredentials(disk.root), keyring: Effect.sync(() => (locked ? unavailable("ItemLocked") : ready)) };
      const { site, ask, stop } = await overRegistry(disk.root, { carrier: disk.carrier, credentials, unavailable: () => locked });
      const send = () => ask("tool call", { tool: "send_message", account: named, input: { conversation: "c-1", text: "hi" }, intentId: "i-1" });
      const whileLocked = await send();
      disk.fill(refusal);
      locked = false;
      const refused = [await send(), await ask("limit show", { account: named }), await ask("feed snapshot", { account: named }), site.requests().length];
      disk.free();
      const after = [await send(), await send()];
      const read = () => ask("tool call", { tool: "get_conversation", account: named, input: { id: "c-1" } });
      const reads = [await read(), await read()];
      await stop();
      expect({ whileLocked, refused, after, messages: site.mutations(), reads }).toEqual({
        whileLocked: { _tag: "StoreLocked" },
        refused: [fullRegister, fullRegister, fullRegister, 0],
        after: sentOnce.later,
        messages: 1,
        reads: ["live", "mirror"].map((source) => expect.objectContaining({ observation: expect.objectContaining({ source }) })),
      });
    }));
});
