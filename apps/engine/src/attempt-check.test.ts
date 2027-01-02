import { afterEach, describe, expect, onTestFinished, test } from "bun:test";
import path from "node:path";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { Level } from "@ownmcp.dev/contracts/grant";
import { Deferred, Duration, Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { foundOf, lookupEnrolment, lookupService, Messages, sendingAgain, writing } from "../test/lookup-integration.ts";
import { actionOver, callAction, grantOver, integration, scriptedLease, servesFrom } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, enrolmentWith, gate, grantedIn, joinedIn, startedOn } from "../test/registered-accounts.ts";
import type { Endpoint } from "./endpoint.ts";
import { freshGrant, stdio } from "./profiles.ts";

afterEach(closeAll);

const listed = Schema.decodeUnknownSync(Schema.Struct({ attempts: Schema.Array(Schema.Struct({ attemptId: Schema.String, state: Schema.String })) }));

const maybe = expect.objectContaining({ state: "maybe_committed", retry: "check_first" });

const committed = (value: unknown) => expect.objectContaining({ state: "committed", value });

const speaking = async (target: Endpoint, account: string, profile?: string) => {
  const { outcome, called } = await assistantAt(target, profile);
  const attempt = (intentId: string) => ({ tool: writing, account, intentId });
  return {
    target,
    outcome,
    send: (intentId: string, text = "hello") => outcome(writing, { account, conversation: "c-1", text, intentId }),
    repeat: (repeatOf: string) => outcome(writing, { account, conversation: "c-1", text: "hello", repeatOf }),
    check: (intentId: string) => outcome("ownmcp_attempt_check", attempt(intentId)),
    whole: async (intentId: string) => JSON.stringify((await called("ownmcp_attempt_check", attempt(intentId))).result),
    show: (intentId: string) => outcome("ownmcp_attempt_show", attempt(intentId)),
    owner: { send: (by: { readonly intentId: string } | { readonly repeatOf: string }, text = "hello") => answerOf(actionOver(target, "tool call", { tool: writing, account, input: { conversation: "c-1", text }, ...by })), check: (intentId: string) => answerOf(actionOver(target, "attempt check", attempt(intentId))) },
    idOf: async () => listed(await outcome("ownmcp_attempt_list", { tool: writing, account })).attempts[0]?.attemptId ?? "",
  };
};

const installed = async (label: string, profiles?: ReadonlyArray<string>) => {
  const root = scratch(`attempt-check-${label}`);
  const [account = ""] = await joinedIn(root, 1);
  grantedIn(root, { [account]: "readWrite" }, [], profiles);
  return { root, account, service: lookupService() };
};

const started = async (label: string, lookup?: Parameters<typeof lookupEnrolment>[1]) => {
  const { root, account, service } = await installed(label);
  const engine = await startedOn(root, lookupEnrolment(service, lookup));
  return { root, account, service, ...engine, ...(await speaking(engine.target, account)) };
};

const counted = ({ reads, sends }: ReturnType<typeof lookupService>) => ({ reads: reads(), sends: sends() });

const granting = (target: Endpoint, account: string, level: Level) =>
  grantOver(target, { principal: stdio("default"), selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account, integration, level, exceptions: [] }] });

describe("a check of a write with an unclear end", () => {
  test("settles it with the id, the chat and the time of the message that arrived, reads once and sends nothing", async () => {
    const { service, send, check, show, outcome, idOf } = await started("arrived");
    service.script.ends = "lost";
    const sent = await send("i-1");
    const before = await show("i-1");
    const checked = await check("i-1");
    const [message] = service.messages;
    if (message === undefined) throw new Error("The service holds no message.");
    const settled = { counts: counted(service), shown: await show("i-1"), byId: await outcome("ownmcp_attempt_check", { attemptId: await idOf() }), again: await check("i-1"), after: counted(service), messages: service.messages.length };
    const end = committed(foundOf(message));
    expect({ sent, before, checked, ...settled }).toEqual({ sent: "OutcomeUnknown", before: maybe, checked: end, counts: { reads: 1, sends: 1 }, shown: end, byId: end, again: end, after: { reads: 1, sends: 1 }, messages: 1 });
  });

  test("answers by attempt id for the message of that write, also beside a repeated one with the same text", async () => {
    const { service, send, repeat, outcome, idOf } = await started("same-text");
    service.script.ends = "lost";
    await send("i-1");
    const first = await idOf();
    const checked = [await outcome("ownmcp_attempt_check", { attemptId: first })];
    const repeated = [await repeat(first), await repeat(first)];
    checked.push(await outcome("ownmcp_attempt_check", { attemptId: await idOf() }));
    const [one, two] = service.messages;
    if (one === undefined || two === undefined) throw new Error("The service holds fewer than two messages.");
    expect({ repeated, checked, texts: service.messages.map(({ text }) => text), counts: counted(service) }).toEqual({ repeated: ["AttemptHeld", "OutcomeUnknown"], checked: [committed(foundOf(one)), committed(foundOf(two))], texts: ["hello", "hello"], counts: { reads: 2, sends: 2 } });
  });

  test("lets the person who found their message on the site send it once more by naming it, over RPC", async () => {
    const { target, account, service, owner } = await started("owner");
    service.script.ends = "lost";
    const sent = await owner.send({ intentId: "i-1" });
    const shown = await answerOf(actionOver(target, "attempt show", { tool: writing, account, intentId: "i-1" }));
    const repeatOf = String(Reflect.get(Object(shown), "attemptId"));
    await owner.check("i-1");
    service.script.ends = "accepted";
    const repeated = [await owner.send({ repeatOf }), await owner.send({ repeatOf }), await owner.send({ repeatOf })];
    expect({ sent, repeated, sends: service.sends() }).toEqual({ sent: "OutcomeUnknown", repeated: ["AttemptHeld", expect.objectContaining({ result: { id: "m-2" } }), expect.objectContaining({ result: expect.objectContaining({ outcome: "committed" }) })], sends: 2 });
  });

  test("shows the person in the app the lost write of the app, by intent and by attempt, checks it, and sends once more by naming it", async () => {
    const { target, account, service } = await started("app");
    await grantOver(target, { principal: { entry: "desktop" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account, integration, level: "readWrite", exceptions: [] }] });
    const press = (by: { readonly intentId: string } | { readonly repeatOf: string }) => answerOf(actionOver(target, "catalog call", { tool: writing, account, input: { conversation: "c-1", text: "hello" }, ...by }));
    const shownBy = (request: object, name = "attempt show") => answerOf(actionOver(target, name, request));
    const named = { tool: writing, account, intentId: "i-1" };
    service.script.ends = "lost";
    const sent = await press({ intentId: "i-1" });
    const shown = await shownBy(named);
    const attemptId = String(Reflect.get(Object(shown), "attemptId"));
    const byId = await shownBy({ attemptId });
    const checked = await shownBy({ attemptId }, "attempt check");
    service.script.ends = "accepted";
    const repeated = [await press({ repeatOf: attemptId }), await press({ repeatOf: attemptId })];
    const unclear = expect.objectContaining({ state: "maybe_committed", principal: { entry: "desktop" }, until: expect.anything() });
    expect({ sent, shown, byId, checked, repeated, counts: counted(service) }).toEqual({
      sent: "OutcomeUnknown",
      shown: unclear,
      byId: unclear,
      checked: expect.objectContaining({ state: "committed", principal: { entry: "desktop" } }),
      repeated: ["AttemptHeld", expect.objectContaining({ result: { id: "m-2" } })],
      counts: { reads: 1, sends: 2 },
    });
  });

  test.each(["in the same engine", "after a restart"])("tells two assistants that a lost message arrived before either sends it once more, %s", async (when) => {
    const { root, account, service } = await installed("two", ["default", "work"]);
    const engine = await startedOn(root, lookupEnrolment(service));
    const [first, second] = [await speaking(engine.target, account), await speaking(engine.target, account, "work")];
    service.script.ends = "lost";
    const lost = await first.send("i-1");
    const asked = await second.send("i-1");
    const attempt = await first.idOf();
    service.script.ends = "accepted";
    await first.check("i-1");
    if (when === "after a restart") await engine.stop();
    const { target } = when === "after a restart" ? await startedOn(root, lookupEnrolment(service)) : engine;
    const both = [await speaking(target, account), await speaking(target, account, "work")];
    const round = async () => ({ answers: [await both[0]?.repeat(attempt), await both[1]?.repeat(attempt)], sends: service.sends() });
    expect({ lost, asked, told: await round(), repeated: await round(), again: (await round()).sends }).toEqual({
      lost: "OutcomeUnknown",
      asked: "AttemptOpen",
      told: { answers: ["AttemptHeld", "AttemptHeld"], sends: 1 },
      repeated: { answers: [{ id: "m-2" }, { id: "m-3" }], sends: 3 },
      again: 3,
    });
  });

  test("leaves it unclear when the site has no message, after one read and without a send", async () => {
    const { service, send, check, show } = await started("dropped");
    service.script.ends = "dropped";
    const sent = await send("i-1");
    expect({ sent, checked: await check("i-1"), shown: await show("i-1"), counts: counted(service) }).toEqual({ sent: "OutcomeUnknown", checked: maybe, shown: maybe, counts: { reads: 1, sends: 1 } });
  });

  test("leaves the write unclear after a failed read and logs why, and a wait of the site holds back the next read", async () => {
    const { service, send, check, show, logs } = await started("failed");
    const { script } = service;
    const failing = (reason: ChatError.ChatErrorReason) => Effect.fail(new ChatError.ChatError({ platform: "lookup", op: "findPost", reason }));
    script.ends = "lost";
    await send("i-1");
    script.answer = failing(new ChatError.Transport({ retry: "retry" }));
    const lost = await check("i-1");
    script.answer = Effect.succeed({ id: "m-1" });
    const unreadable = await check("i-1");
    const between = await show("i-1");
    script.answer = failing(new ChatError.RateLimited({ retryAfter: Duration.minutes(5) }));
    const limited = [await check("i-1"), await check("i-1")];
    const reasons = logs.flatMap((line) => /ended with (\w+), so the write stays unclear/u.exec(line)?.[1] ?? []);
    expect({ lost, unreadable, reasons, between, limited, shown: await show("i-1"), counts: counted(service) }).toEqual({ lost: maybe, unreadable: maybe, reasons: ["NetworkUnavailable", "UpstreamChanged"], between: maybe, limited: ["Cooldown", "Cooldown"], shown: maybe, counts: { reads: 3, sends: 1 } });
  });

  test("answers both of two checks at once with the one stored value", async () => {
    const { service, send, check, show } = await started("both");
    const both = Deferred.makeUnsafe<void>();
    service.script.ends = "lost";
    await send("i-1");
    service.script.looking = Effect.suspend(() => (service.reads() === 2 ? Effect.asVoid(Deferred.succeed(both, undefined)) : Deferred.await(both)));
    const checked = await Promise.all([check("i-1"), check("i-1")]);
    const [message] = service.messages;
    const end = message === undefined ? undefined : committed(foundOf(message));
    expect({ checked, shown: await show("i-1"), counts: counted(service) }).toEqual({ checked: [end, end], shown: end, counts: { reads: 2, sends: 1 } });
  });

  test.each([
    ["gets no answer", Effect.fail(new ChatError.ChatError({ platform: "lookup", op: "findPost", reason: new ChatError.Transport({ retry: "retry" }) }))],
    ["is refused", Effect.fail(new ChatError.ChatError({ platform: "lookup", op: "findPost", reason: new ChatError.Forbidden({}) }))],
    ["gets an unreadable answer", Effect.succeed({ id: "m-1" })],
  ] as const)("tells an assistant nothing that reads as not sent when the lookup %s", async (_, answer) => {
    const { service, send, whole } = await started("whole");
    service.script.ends = "lost";
    await send("i-1");
    service.script.answer = answer;
    const told = await whole("i-1");
    expect(told).toContain("maybe_committed");
    expect(told).not.toMatch(/no effect|not sent|nothing was|call again|send|try again|isError/iu);
  });

  test("cannot send through the lookup", async () => {
    const { service, send, check, show } = await started("sends", ({ attempt }) => sendingAgain(attempt));
    service.script.ends = "lost";
    await send("i-1");
    service.script.ends = "accepted";
    expect({ checked: await check("i-1"), shown: await show("i-1"), counts: counted(service), messages: service.messages.length }).toEqual({ checked: maybe, shown: maybe, counts: { reads: 0, sends: 1 }, messages: 1 });
  });
});

describe("a check that reads nothing", () => {
  test.each([
    ["declares no lookup", "none"],
    ["has no lookup for the tool", () => undefined],
  ] as const)("answers with the stored state when the integration %s", async (_, lookup) => {
    const { service, send, check } = await started("declares-none", lookup);
    service.script.ends = "lost";
    await send("i-1");
    expect({ checked: await check("i-1"), counts: counted(service) }).toEqual({ checked: maybe, counts: { reads: 0, sends: 1 } });
  });

  test("answers with the state of a write that still runs, and of one that is settled", async () => {
    const { service, send, check } = await started("runs");
    const { reached, open, wait } = gate();
    service.script.sending = wait;
    const sending = send("i-1");
    await reached;
    const running = await check("i-1");
    open();
    const sent = await sending;
    expect({ running, sent, settled: await check("i-1"), counts: counted(service) }).toEqual({ running: expect.objectContaining({ state: "pending" }), sent: { id: "m-1" }, settled: committed({ id: "m-1" }), counts: { reads: 0, sends: 1 } });
  });

  test("answers AccountPaused for a paused account, GrantDenied without the right to write, and AccountDisconnected after a disconnect", async () => {
    const { target, account, service, send, check, owner, show } = await started("refused");
    service.script.ends = "lost";
    await send("i-1");
    await owner.send({ intentId: "i-2" }, "from the owner");
    await callAction(target, "account pause", { account });
    const paused = [await check("i-1"), await owner.check("i-2")];
    await callAction(target, "account resume", { account });
    await granting(target, account, "read");
    const readOnly = await check("i-1");
    await granting(target, account, "readWrite");
    await callAction(target, "account disconnect", { account });
    const disconnected = [await check("i-1"), await owner.check("i-2")];
    expect({ paused, readOnly, disconnected, shown: await show("i-1"), counts: counted(service) }).toEqual({
      paused: ["AccountPaused", "AccountPaused"],
      readOnly: "GrantDenied",
      disconnected: ["AccountDisconnected", "AccountDisconnected"],
      shown: maybe,
      counts: { reads: 0, sends: 2 },
    });
  });

  test("knows no write of an account that is deleted, and says from when one can be missing", async () => {
    const { target, account, service, send, check } = await started("deleted");
    await grantOver(target, { ...freshGrant(stdio("default")), entries: [] });
    service.script.ends = "lost";
    await send("i-1");
    await callAction(target, "account disconnect", { account });
    const deleted = await callAction(target, "account delete-data", { account, classes: ["mirror"] });
    expect({ deleted, checked: await check("i-1"), counts: counted(service) }).toEqual({ deleted: expect.objectContaining({ state: "erased" }), checked: { state: "absent", journalSince: expect.any(String) }, counts: { reads: 0, sends: 1 } });
  });

  test("answers with the stored state after the integration left", async () => {
    const { root, account, service, send, stop } = await started("left");
    service.script.ends = "lost";
    await send("i-1");
    await stop();
    const { target } = await startedOn(root, enrolmentWith(scriptedLease(() => Effect.die(new Error("No integration is installed."))).lease, new Map()));
    const { check } = await speaking(target, account);
    expect({ checked: await check("i-1"), counts: counted(service) }).toEqual({ checked: maybe, counts: { reads: 0, sends: 1 } });
  });

  test("answers another caller as for an id that nobody has", async () => {
    const { service, send, idOf, owner, target } = await started("scope");
    service.script.ends = "lost";
    await send("i-1");
    const byId = (attemptId: string) => answerOf(actionOver(target, "attempt check", { attemptId }));
    const [others, invented] = [[await owner.check("i-1"), await byId(await idOf())], [await owner.check("i-9"), await byId("invented")]];
    expect({ others, invented, counts: counted(service) }).toEqual({ others: [{ state: "absent" }, { state: "absent" }], invented: others, counts: { reads: 0, sends: 1 } });
  });
});

test("a caller that loses its right to write during the read gets GrantDenied, and the write stays unclear", async () => {
  const { target, account, service, send, check, show } = await started("revoked");
  const { reached, open, wait } = gate();
  service.script.ends = "lost";
  await send("i-1");
  service.script.looking = wait;
  const checking = check("i-1");
  await reached;
  await granting(target, account, "read");
  open();
  const checked = await checking;
  await granting(target, account, "readWrite");
  expect({ checked, shown: await show("i-1"), counts: counted(service) }).toEqual({ checked: "GrantDenied", shown: maybe, counts: { reads: 1, sends: 1 } });
});

test("an engine that ends between the read and the record leaves the write unclear, and the next check settles it", async () => {
  const { root, account, service, send, stop } = await started("cut");
  service.script.ends = "lost";
  await send("i-1");
  await stop();
  const kept = Schema.encodeSync(Messages)(service.messages);
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../test/attempt-check-child.ts"), root, scratch("attempt-check-child"), kept], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const line = new TextDecoder().decode((await child.stdout.getReader().read()).value);
  const target: Endpoint = JSON.parse(line);
  servesFrom(target, root);
  const cut = (await speaking(target, account)).check("i-1");
  const ended = await Promise.race([child.exited, cut.then(() => "answered", () => child.exited)]);
  const { target: next } = await startedOn(root, lookupEnrolment(service));
  const { check, show } = await speaking(next, account);
  const [message] = service.messages;
  const end = message === undefined ? undefined : committed(foundOf(message));
  expect({ ended: ended !== "answered" && ended !== 0, shown: await show("i-1"), checked: await check("i-1"), counts: counted(service) }).toEqual({ ended: true, shown: maybe, checked: end, counts: { reads: 1, sends: 1 } });
});
