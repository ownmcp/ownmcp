import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type Grant, GrantAccess } from "@ownmcp.dev/contracts/grant";
import { ActivityPage, LimitShown } from "@ownmcp.dev/contracts/settings";
import { type Executor, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Effect, Result, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureRecipe, fixtureSite, integration } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, gate, grantedIn, inRegistry, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";

afterEach(closeAll);

const decodeLimits = Schema.decodeUnknownSync(Schema.toType(LimitShown));

const decodeChanges = Schema.decodeUnknownSync(Schema.toType(ActivityPage));

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const textOf = (reply: Awaited<ReturnType<Awaited<ReturnType<typeof assistantAt>>["called"]>>) => JSON.stringify(reply.result?.["content"] ?? "");

const stateIn = (answer: unknown) => (typeof answer === "object" && answer !== null && "state" in answer ? answer.state : answer);

describe("the disconnect of an account", () => {
  test("ends a held read as AccountDisconnected and a held write as OutcomeUnknown, sends nothing of a call that waits or comes later, keeps the attempts readable, and another account answers all the while", async () => {
    const root = scratch("disconnect-running");
    const [first = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    const [atRead, atWrite, atLease] = [gate(), gate(), gate()];
    const holds = { site: false, lease: false };
    const retired: Array<string> = [];
    let arrived = 0;
    const lostAt = (held: typeof atRead, operation: string) => Effect.andThen(held.wait, Effect.fail(new ReplyLost({ operation })));
    const counted = (account: string) => Effect.sync(() => void (arrived += account === first ? 1 : 0));
    const executor: Executor = {
      ...site.executor,
      read: (request) => Effect.andThen(counted(request.account), holds.site && request.operation === "session" && request.account === first ? lostAt(atRead, request.operation) : site.executor.read(request)),
      write: (request) => Effect.andThen(counted(request.account), holds.site ? lostAt(atWrite, request.operation) : site.executor.write(request)),
    };
    grantedIn(root, { [first]: "readWrite", [other]: "readWrite" });
    const { target, stateOf } = await startedAt(
      root,
      (account) => Effect.suspend(() => (holds.lease && account === first ? Effect.as(atLease.wait, executor) : Effect.succeed(executor))),
      (account) =>
        Effect.sync(() => {
          retired.push(account);
          for (const held of [atRead, atWrite, atLease]) held.open();
        }),
    );
    const { outcome } = await assistantAt(target);
    const send = (text: string, intentId: string) => outcome("send_message", { account: first, conversation: "c-1", text, intentId });
    const attempt = async (intentId: string) => stateIn(await outcome("ownmcp_attempt_show", { tool: "send_message", account: first, intentId }));
    const whoami = (account: string) => outcome("whoami", { account });
    const sent = await send("hi", "i-1");
    holds.site = true;
    const [reading, writing] = [whoami(first), send("later", "i-2")];
    await Promise.all([atRead.reached, atWrite.reached]);
    holds.lease = true;
    const waiting = whoami(first);
    await atLease.reached;
    const before = arrived;
    const leaving = callAction(target, "account disconnect", { account: first });
    const stored = await until(async () => (await stateOf(first)) === "disconnected");
    const during = { first: await whoami(first), other: await whoami(other), retired: [...retired] };
    const answers = [await leaving, await callAction(target, "account disconnect", { account: first })];
    const ended = { read: await reading, write: await writing, waiting: await waiting };
    const after = { repeated: await send("hi", "i-1"), attempts: [await attempt("i-1"), await attempt("i-2")], other: await whoami(other) };
    expect({ sent, stored, during, answers, ended, after, retired, requests: arrived - before }).toEqual({
      sent: { id: "c-1-m2" },
      stored: true,
      during: { first: "AccountDisconnected", other: { id: other }, retired: [] },
      answers: [1, 2].map(() => ({ account: first, state: "disconnected" })),
      ended: { read: "AccountDisconnected", write: "OutcomeUnknown", waiting: "AccountDisconnected" },
      after: { repeated: "AccountDisconnected", attempts: ["committed", "maybe_committed"], other: { id: other } },
      retired: [first, first],
      requests: 0,
    });
  });

  test("gives a write the result that arrives within the 5 seconds, and refuses a read that ends in this time and a write that was not sent", async () => {
    const root = scratch("disconnect-answered");
    const [account = ""] = await joinedIn(root, 1);
    const site = fixtureSite();
    const [atRead, atWrite, atLease] = [gate(), gate(), gate()];
    let busy = false;
    const executor: Executor = {
      ...site.executor,
      read: (request) => Effect.andThen(request.operation === "session" ? atRead.wait : Effect.void, site.executor.read(request)),
      write: (request) => Effect.tap(site.executor.write(request), () => atWrite.wait),
    };
    grantedIn(root, { [account]: "readWrite" });
    const { target, stateOf } = await startedAt(root, () => Effect.suspend(() => (busy ? Effect.as(atLease.wait, executor) : Effect.succeed(executor))));
    const { outcome } = await assistantAt(target);
    const send = (text: string, intentId: string) => outcome("send_message", { account, conversation: "c-1", text, intentId });
    const [reading, writing] = [outcome("whoami", { account }), send("hi", "i-1")];
    await Promise.all([atRead.reached, atWrite.reached]);
    busy = true;
    const waiting = send("later", "i-2");
    await atLease.reached;
    const leaving = callAction(target, "account disconnect", { account });
    const stored = await until(async () => (await stateOf(account)) === "disconnected");
    for (const held of [atRead, atWrite, atLease]) held.open();
    expect({ stored, left: await leaving, read: await reading, write: await writing, waiting: await waiting }).toEqual({
      stored: true,
      left: { account, state: "disconnected" },
      read: "AccountDisconnected",
      write: { id: "c-1-m2" },
      waiting: "AccountDisconnected",
    });
  });

  test("an action that a Save turns on for another account stays off on the account that left after the page was opened, also after its return, and its other actions come back", async () => {
    const root = scratch("disconnect-saved");
    const [stays = "", leaves = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    const { tools } = fixtureRecipe.document;
    const known = Object.keys(tools).filter((name) => name !== "whoami");
    const grant: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "off", known, entries: [] };
    fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [grant] }));
    const engine = await startedAt(root, () => Effect.succeed(site.executor));
    const callsAt = async (target: typeof engine.target) => {
      const { outcome } = await assistantAt(target);
      return async (account: string) => [await outcome("whoami", { account }), stateIn(await outcome("get_conversation", { account, id: "c-1" }))].map((answer) => (typeof answer === "object" ? "answered" : answer));
    };
    const page = decodeAccess(await callAction(engine.target, "client access", { principal: grant.principal }));
    await callAction(engine.target, "account disconnect", { account: leaves });
    const entry = (account: string) => ({ kind: "account" as const, account, integration, level: "readWrite" as const, exceptions: [] });
    const shown = { ...page.grant, known: [...known, "whoami"], entries: [entry(stays), entry(leaves)] };
    await callAction(engine.target, "client grant", { grant: shown, expectedRevision: page.revision, edit: { accepted: [{ resource: { kind: "account", account: stays, integration }, names: ["whoami"] }], removed: [] } });
    const chosen = await (await callsAt(engine.target))(stays);
    await engine.stop();
    const back = await inRegistry(root, (registry) => registry.connect(leaves, 2, "several"));
    const again = await callsAt((await startedAt(root, () => Effect.succeed(site.executor))).target);
    expect({ chosen, back: back._tag, returned: await again(leaves), stays: await again(stays) }).toEqual({ chosen: ["answered", "answered"], back: "Done", returned: ["GrantDenied", "answered"], stays: ["answered", "answered"] });
  });

  test("a repeat with the intent id and without an account names the disconnected account of the first attempt, and never leaves from the other account", async () => {
    const root = scratch("disconnect-repeated");
    const [first = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    const from: Array<string> = [];
    const fails = { reply: false, session: false };
    const executor: Executor = {
      ...site.executor,
      write: (request) =>
        Effect.suspend(() => {
          from.push(request.account);
          return fails.reply ? Effect.fail(new ReplyLost({ operation: request.operation })) : site.executor.write(request);
        }),
    };
    grantedIn(root, { [first]: "readWrite", [other]: "readWrite" });
    const { target } = await startedAt(root, (account) => Effect.suspend(() => (fails.session ? Effect.fail(new SessionUnavailable({ account })) : Effect.succeed(executor))));
    const { called, outcome } = await assistantAt(target);
    const write = (intentId: string, account?: string) => outcome("send_message", { conversation: "c-1", text: `text of ${intentId}`, intentId, ...(account === undefined ? {} : { account }) });
    fails.session = true;
    const unsent = await write("unsent", first);
    fails.session = false;
    const sent = await write("sent", first);
    fails.reply = true;
    const unclear = await write("unclear", first);
    fails.reply = false;
    await callAction(target, "account disconnect", { account: first });
    const repeated = [];
    for (const intentId of ["unsent", "sent", "unclear"]) {
      for (const named of [{}, { account: first }]) repeated.push(textOf(await called("send_message", { conversation: "c-1", text: `text of ${intentId}`, intentId, ...named })).includes(`The disconnected account is ${first}.`));
    }
    const next = await write("next");
    expect({ unsent, sent, unclear, repeated, next, from }).toEqual({
      unsent: "SessionUnavailable",
      sent: { id: "c-1-m2" },
      unclear: "OutcomeUnknown",
      repeated: [true, true, true, true, true, true],
      next: { id: "c-1-m3" },
      from: [first, first, other],
    });
  });

  test("is told to an assistant that may use the tool on the account, while one without this right gets the answer for an account that never existed, as does an account in a state from a later version", async () => {
    const root = scratch("disconnect-told");
    const [writes = "", reads = "", hidden = "", stays = "", later = ""] = await joinedIn(root, 5);
    grantedIn(root, { [writes]: "readWrite", [reads]: "read", [stays]: "read", [later]: "readWrite" });
    const db = new Database(registryFile(root));
    db.query("UPDATE account SET state = 'resting' WHERE selector = ?").run(later);
    db.close();
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    for (const account of [writes, reads, hidden]) await callAction(target, "account disconnect", { account });
    const { called } = await assistantAt(target);
    const told = async (tool: "whoami" | "send_message", account?: string) => {
      const text = textOf(await called(tool, { ...(tool === "send_message" ? { conversation: "c-1", text: "hi" } : {}), ...(account === undefined ? {} : { account }) }));
      return [writes, reads, hidden, stays, later].filter((each) => text.includes(each)).concat(text.includes("GrantDenied") ? ["GrantDenied"] : []);
    };
    expect({
      writes: [await told("whoami", writes), await told("send_message", writes)],
      reads: [await told("whoami", reads), await told("send_message", reads)],
      hidden: [await told("whoami", hidden), await told("whoami", freshSelector())],
      later: await told("whoami", later),
      unnamed: await told("send_message"),
    }).toEqual({
      writes: [[writes], [writes]],
      reads: [[reads], ["GrantDenied"]],
      hidden: [["GrantDenied"], ["GrantDenied"]],
      later: ["GrantDenied"],
      unnamed: [writes],
    });
  });

  test("is told to the owner for the only account of a site, with and without its name, and for no other account or tool", async () => {
    const root = scratch("disconnect-only");
    const [account = ""] = await joinedIn(root, 1);
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    await callAction(target, "account disconnect", { account });
    const told = async (tool: string, named: { readonly account?: string }) => {
      const answer = await actionOver(target, "tool call", { tool, input: {}, ...named });
      return Result.isFailure(answer) ? answer.failure : "answered";
    };
    expect({
      only: [await told("whoami", { account }), await told("whoami", {}), await told("send_message", { account })],
      absent: [await told("whoami", { account: freshSelector() }), await told("no_such_tool", { account })],
    }).toEqual({
      only: [1, 2, 3].map(() => ({ _tag: "AccountDisconnected", accounts: [account] })),
      absent: [1, 2].map(() => ({ _tag: "GrantDenied" })),
    });
  });

  test("needs the right of limit set, answers a repeated call alike, and leaves one entry each in activity device, but none for a text longer than a selector", async () => {
    const root = scratch("disconnect-rights");
    const [writes = "", reads = ""] = await joinedIn(root, 2);
    grantedIn(root, { [writes]: "readWrite", [reads]: "read" });
    const { target, stateOf } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    const { outcome } = await assistantAt(target);
    const absent = freshSelector();
    const byAssistant = [];
    for (const account of [writes, writes, reads, absent, "a".repeat(13)]) byAssistant.push(await outcome("ownmcp_account_disconnect", { account }));
    const untouched = await stateOf(reads);
    const byOwner = [];
    for (const account of [reads, absent]) byOwner.push(await answerOf(actionOver(target, "account disconnect", { account })));
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ byAssistant, untouched, byOwner }).toEqual({
      byAssistant: [{ account: writes, state: "disconnected" }, { account: writes, state: "disconnected" }, "GrantDenied", "GrantDenied", "InputInvalid"],
      untouched: "active",
      byOwner: [{ account: reads, state: "disconnected" }, ["InputInvalid", ["/account"]]],
    });
    expect(attempts.flatMap(({ by, action, target: on, outcome: end }) => (action === "account disconnect" ? [[by.kind, on, end]] : [])).toReversed()).toEqual([
      ["assistant", writes, { kind: "returned", state: "disconnected" }],
      ["assistant", writes, { kind: "returned", state: "disconnected" }],
      ["assistant", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", absent, { kind: "failed", error: "GrantDenied" }],
      ["owner", reads, { kind: "returned", state: "disconnected" }],
      ["owner", absent, { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("keeps its limits and their changes readable for the owner and closed for an assistant, and takes no new limit, while an account without its integration says so", async () => {
    const root = scratch("disconnect-changes");
    const [account = ""] = await joinedIn(root, 1);
    const unloaded = freshSelector();
    await inRegistry(root, (registry) => registry.enrol(unloaded, "not-installed", "several"));
    grantedIn(root, { [account]: "readWrite" });
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    const { outcome } = await assistantAt(target);
    const day = decodeLimits(await callAction(target, "limit show", { account })).limits.find(({ key }) => key === "day");
    const lower = { account, key: "day" as const, limit: 50, expectedRevision: day?.configured.revision ?? "" };
    await callAction(target, "limit set", lower);
    await callAction(target, "account disconnect", { account });
    const kept = decodeLimits(await callAction(target, "limit show", { account })).limits.find(({ key }) => key === "day")?.configured.limit;
    const changes: ReadonlyArray<unknown> = decodeChanges(await callAction(target, "activity list", { account })).changes.map((change) => ("values" in change ? change.values : change.history));
    expect({ kept, changes, assistant: [await outcome("ownmcp_activity_list", { account }), await outcome("ownmcp_limit_show", { account })], again: await answerOf(actionOver(target, "limit set", { ...lower, limit: 40 })), unloaded: await answerOf(actionOver(target, "limit show", { account: unloaded })) }).toEqual({
      kept: 50,
      changes: [{ before: day?.configured.limit, after: 50 }],
      assistant: ["GrantDenied", "GrantDenied"],
      again: ["InputInvalid", ["/account"]],
      unloaded: "RecipeRemoved",
    });
  });

  test("answers StoreRefused while the accounts cannot be read", async () => {
    const root = scratch("disconnect-unread");
    fs.writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    expect(await answerOf(actionOver(target, "account disconnect", { account: freshSelector() }))).toBe("StoreRefused");
  });
});
