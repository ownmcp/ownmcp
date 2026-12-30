import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Executor } from "@ownmcp.dev/core/executor";
import { clientList } from "@ownmcp.dev/actions/registry";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, gate, grantedIn, inRegistry, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";

afterEach(closeAll);

const decodeProfiles = Schema.decodeUnknownSync(Schema.toType(clientList.successSchema));

describe("the pause of an account", () => {
  test("a paused account keeps its tools listed, answers no call, not even from a stored answer, and looks like an absent one to a client without access", async () => {
    const root = scratch("pause-listed");
    const [covered = "", uncovered = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    grantedIn(root, { [covered]: "readWrite" }, ["whoami"]);
    const { target } = await startedAt(root, () => Effect.succeed(site.executor));
    const { listed, outcome } = await assistantAt(target);
    const read = (account: string) => outcome("get_conversation", { account, id: "c-1" });
    const live = await read(covered);
    const stored = await read(covered);
    const sent = site.requests().length;
    const tools = await listed();
    const answers = [await callAction(target, "account pause", { account: covered }), await callAction(target, "account pause", { account: uncovered })];
    const paused = {
      tools: await listed(),
      stored: await read(covered),
      write: await outcome("send_message", { account: covered, conversation: "c-1", text: "hi", intentId: "i-1" }),
      uncovered: await read(uncovered),
      absent: await read(freshSelector()),
      hidden: await outcome("whoami", { account: covered }),
    };
    const whilePaused = site.requests().length - sent;
    await callAction(target, "account resume", { account: covered });
    expect({ same: JSON.stringify(stored) === JSON.stringify(live), sent, answers, paused, whilePaused, resumed: await read(covered) }).toEqual({
      same: true,
      sent: 1,
      answers: [covered, uncovered].map((account) => ({ account, state: "paused" })),
      paused: { tools, stored: "AccountPaused", write: "AccountPaused", uncovered: "GrantDenied", absent: "GrantDenied", hidden: -32602 },
      whilePaused: 0,
      resumed: live,
    });
    expect(tools).toContain("send_message");
  });

  test("a paused account sends none of the calls that wait, and the pause answers after its one request at the site and before the request of another account", async () => {
    const root = scratch("pause-running");
    const [first = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    const arrived: Array<string> = [];
    const [atSite, ofOther, beforeSite] = [gate(), gate(), gate()];
    const executor: Executor = {
      ...site.executor,
      read: (request) =>
        Effect.suspend(() => {
          arrived.push(request.account === first ? "first" : "other");
          return Effect.tap(site.executor.read(request), () => (request.account === first ? atSite : ofOther).wait);
        }),
    };
    grantedIn(root, { [first]: "readWrite", [other]: "readWrite" });
    let leases = 0;
    const waiting = Promise.withResolvers<void>();
    const { target, stateOf } = await startedAt(root, (account) =>
      Effect.suspend(() => {
        if (account !== first) return Effect.succeed(executor);
        leases += 1;
        if (leases === 3) waiting.resolve();
        return leases === 1 ? Effect.succeed(executor) : Effect.as(beforeSite.wait, executor);
      }),
    );
    const { outcome } = await assistantAt(target);
    const held = outcome("whoami", { account: other });
    const running = outcome("whoami", { account: first });
    await Promise.all([atSite.reached, ofOther.reached]);
    const waits = [outcome("whoami", { account: first }), outcome("whoami", { account: first })];
    await waiting.promise;
    let answered = false;
    const pausing = callAction(target, "account pause", { account: first }).then((answer) => {
      answered = true;
      return answer;
    });
    const stored = await until(async () => (await stateOf(first)) === "paused");
    const early = answered;
    beforeSite.open();
    const refused = await Promise.all(waits);
    const stillRunning = !answered;
    atSite.open();
    const answer = await pausing;
    const requests = [...arrived].toSorted();
    ofOther.open();
    expect({ stored, early, refused, stillRunning, answer, requests, running: await running, held: await held }).toEqual({
      stored: true,
      early: false,
      refused: ["AccountPaused", "AccountPaused"],
      stillRunning: true,
      answer: { account: first, state: "paused" },
      requests: ["first", "other"],
      running: { id: first },
      held: { id: other },
    });
  });

  test.each([
    ["the pause that its assistant began", false],
    ["the pause that its assistant began and cancelled", true],
  ])("a client undo answers after %s", async (_, cancels) => {
    const root = scratch("pause-undone");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const profiles = path.join(root, "profiles.json");
    fs.writeFileSync(profiles, JSON.stringify({ ...JSON.parse(fs.readFileSync(profiles, "utf8")), chosen: { "claude-code": "default" } }));
    const site = fixtureSite();
    const atSite = gate();
    const { target, stateOf } = await startedAt(root, () => Effect.succeed({ ...site.executor, read: (request) => Effect.andThen(atSite.wait, site.executor.read(request)) } satisfies Executor));
    const { listed, notify, outcome } = await assistantAt(target);
    const byOwner = answerOf(actionOver(target, "tool call", { tool: "whoami", account, input: {} }));
    await atSite.reached;
    void outcome("ownmcp_account_pause", { account });
    const paused = await until(async () => (await stateOf(account)) === "paused");
    if (cancels) {
      notify("notifications/cancelled", { requestId: 1 });
      await listed();
    }
    let answered = false;
    const undone = callAction(target, "client undo", { client: "claude-code" }).then(() => {
      answered = true;
    });
    await until(async () => decodeProfiles(await callAction(target, "client list", {})).profiles.some(({ disconnected }) => disconnected === true));
    for (let round = 0; round < 3; round += 1) await callAction(target, "client undo", { client: "codex-cli" });
    const early = answered;
    atSite.open();
    await undone;
    expect({ paused, early, byOwner: await byOwner }).toEqual({ paused: true, early: false, byOwner: expect.anything() });
  });

  test("a client undo answers after the browser that starts for a cancelled call", async () => {
    const root = scratch("undo-cancelled");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const profiles = path.join(root, "profiles.json");
    fs.writeFileSync(profiles, JSON.stringify({ ...JSON.parse(fs.readFileSync(profiles, "utf8")), chosen: { "claude-code": "default" } }));
    const site = fixtureSite();
    const browser = gate();
    const { target } = await startedAt(root, () => Effect.as(browser.wait, site.executor));
    const { listed, notify, outcome } = await assistantAt(target);
    void outcome("whoami", { account });
    await browser.reached;
    notify("notifications/cancelled", { requestId: 1 });
    await listed();
    let answered = false;
    const undone = callAction(target, "client undo", { client: "claude-code" }).then(() => {
      answered = true;
    });
    await until(async () => decodeProfiles(await callAction(target, "client list", {})).profiles.some(({ disconnected }) => disconnected === true));
    for (let round = 0; round < 3; round += 1) await callAction(target, "client undo", { client: "codex-cli" });
    const early = answered;
    browser.open();
    await undone;
    expect({ early, requests: site.requests() }).toEqual({ early: false, requests: [] });
  });

  test("a pause answers after the browser that starts for a cancelled call", async () => {
    const root = scratch("pause-cancelled");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const site = fixtureSite();
    const browser = gate();
    const { target, stateOf } = await startedAt(root, () => Effect.as(browser.wait, site.executor));
    const { listed, notify, outcome } = await assistantAt(target);
    void outcome("whoami", { account });
    await browser.reached;
    notify("notifications/cancelled", { requestId: 1 });
    await listed();
    let answered = false;
    const pausing = callAction(target, "account pause", { account }).then(() => {
      answered = true;
    });
    const paused = await until(async () => (await stateOf(account)) === "paused");
    await callAction(target, "account list", {});
    const early = answered;
    browser.open();
    await pausing;
    expect({ paused, early, requests: site.requests() }).toEqual({ paused: true, early: false, requests: [] });
  });

  test("a pause is on disk while it still waits for a request, and holds after the next start", async () => {
    const root = scratch("pause-stopped");
    const [account = ""] = await joinedIn(root, 1);
    const site = fixtureSite();
    const atSite = gate();
    const engine = await startedAt(root, () => Effect.succeed({ ...site.executor, read: (request) => Effect.andThen(atSite.wait, site.executor.read(request)) } satisfies Executor));
    const call = (target: typeof engine.target) => answerOf(actionOver(target, "tool call", { tool: "whoami", account, input: {} }));
    const running = call(engine.target);
    await atSite.reached;
    let answered = false;
    const pausing = callAction(engine.target, "account pause", { account }).then(() => {
      answered = true;
    });
    const paused = await until(async () => (await inRegistry(root, ({ known }) => known)).some(({ held }) => held?._tag === "Paused"));
    const early = answered;
    atSite.open();
    await Promise.all([running, pausing]);
    await engine.stop();
    const again = await startedAt(root, () => Effect.succeed(site.executor));
    const sent = site.requests().length;
    expect({ paused, early, state: await again.stateOf(account), call: await call(again.target), requests: site.requests().length - sent }).toEqual({ paused: true, early: false, state: "paused", call: "AccountPaused", requests: 0 });
  });

  test("account pause and account resume need the right of limit set, answer a repeated call alike, and leave one entry each in activity device, but none for a text longer than a selector", async () => {
    const root = scratch("pause-rights");
    const [writes = "", reads = "", left = ""] = await joinedIn(root, 3);
    await inRegistry(root, (registry) => Effect.all([registry.apply(left, { _tag: "Disconnect" }), registry.apply(reads, { _tag: "SignedOutSeen", connection: 1 })]));
    const site = fixtureSite();
    grantedIn(root, { [writes]: "readWrite", [reads]: "read", [left]: "readWrite" });
    const { target, stateOf } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const absent = freshSelector();
    const byAssistant = [];
    for (const [tool, account] of [["pause", writes], ["pause", writes], ["resume", writes], ["resume", writes], ["pause", reads], ["resume", reads], ["pause", absent], ["pause", left]] as const) byAssistant.push(await outcome(`ownmcp_account_${tool}`, { account }));
    const tooLong = await outcome("ownmcp_account_pause", { account: "a".repeat(13) });
    const untouched = await stateOf(reads);
    const byOwner = [];
    for (const [action, account] of [["account pause", reads], ["account resume", reads], ["account pause", absent], ["account resume", left]] as const) byOwner.push(await answerOf(actionOver(target, action, { account })));
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ byAssistant, tooLong, untouched, byOwner }).toEqual({
      byAssistant: [{ account: writes, state: "paused" }, { account: writes, state: "paused" }, { account: writes, state: "active" }, { account: writes, state: "active" }, "GrantDenied", "GrantDenied", "GrantDenied", "InputInvalid"],
      tooLong: "InputInvalid",
      untouched: "signedOut",
      byOwner: [{ account: reads, state: "paused" }, { account: reads, state: "signedOut" }, ["InputInvalid", ["/account"]], ["InputInvalid", ["/account"]]],
    });
    expect(attempts.flatMap(({ by, action, target: on, outcome: end }) => (action === "account pause" || action === "account resume" ? [[by.kind, action, on, end]] : [])).toReversed()).toEqual([
      ["assistant", "account pause", writes, { kind: "returned", state: "paused" }],
      ["assistant", "account pause", writes, { kind: "returned", state: "paused" }],
      ["assistant", "account resume", writes, { kind: "returned", state: "active" }],
      ["assistant", "account resume", writes, { kind: "returned", state: "active" }],
      ["assistant", "account pause", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account resume", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account pause", absent, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account pause", left, { kind: "failed", error: "InputInvalid" }],
      ["owner", "account pause", reads, { kind: "returned", state: "paused" }],
      ["owner", "account resume", reads, { kind: "returned", state: "signedOut" }],
      ["owner", "account pause", absent, { kind: "failed", error: "InputInvalid" }],
      ["owner", "account resume", left, { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("account pause and account resume answer StoreRefused while the accounts cannot be read", async () => {
    const root = scratch("pause-unread");
    fs.writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    const account = freshSelector();
    expect([await answerOf(actionOver(target, "account pause", { account })), await answerOf(actionOver(target, "account resume", { account }))]).toEqual(["StoreRefused", "StoreRefused"]);
  });
});
