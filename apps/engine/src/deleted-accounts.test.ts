import { afterEach, expect, spyOn, test } from "bun:test";
import fs, { promises } from "node:fs";
import path from "node:path";
import type { Entry, Grant } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import { connectedAs, connectEngineAt, heldClock, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { callAction, grantOver, integration, json, withSettings } from "../test/platform-engine.ts";
import { assistantAt, closeAll, until } from "../test/registered-accounts.ts";
import type { Endpoint } from "./endpoint.ts";
import { closedGrant, freshGrant, stdio } from "./profiles.ts";

const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const days = (count: number) => count * 86_400;

const Revised = Schema.Struct({ limits: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.NullOr(Schema.String), configured: Schema.Struct({ limit: Schema.Number, revision: Schema.String }) })) });

const decodeWrites = Schema.decodeUnknownSync(Schema.Struct({ writes: Schema.Array(Schema.Struct({ attemptId: Schema.String, state: Schema.String })) }));

const readingOnly: Grant = { ...freshGrant(stdio("silent")), selection: { kind: "allAccounts", defaultLevel: "read" } };

const entryOf = (account: string, level: Entry["level"]): Entry => ({ kind: "account", account, integration, level, exceptions: [] });

const world = async (label: string, first: (target: Endpoint, account: string) => Promise<unknown> = async () => undefined) => {
  const root = scratch(`deleted-accounts-${label}`);
  const browser = scriptedBrowser(root, ({ operation, body }) => (operation === "sendMessage" && body?.includes("lost") === true ? json(202, { status: "accepted" }) : undefined));
  const time = heldClock();
  const file = path.join(root, "profiles.json");
  const profiles = ["wide", "named", "blocked", "silent"];
  fs.writeFileSync(file, JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: true })), grants: profiles.map((id) => freshGrant(stdio(id))) }));
  const engine = await connectEngineAt(root, browser, { clock: time.clock });
  stopping.push(engine.stop);
  const left = await connectedAs(engine, browser, "ben");
  await first(engine.target, left);
  await callAction(engine.target, "account disconnect", { account: left });
  const account = await connectedAs(engine, browser, "ann");
  await first(engine.target, account);
  await grantOver(engine.target, { ...closedGrant(stdio("named")), entries: [entryOf(account, "readWrite")] });
  await grantOver(engine.target, { ...freshGrant(stdio("blocked")), entries: [entryOf(account, "none")] });
  const disconnected = () => callAction(engine.target, "account disconnect", { account });
  const deleted = () => callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
  const entries = (): Readonly<Record<string, unknown>> => {
    const { grants } = JSON.parse(fs.readFileSync(file, "utf8")) as { readonly grants: ReadonlyArray<Grant> };
    return Object.fromEntries(grants.flatMap(({ principal, selection, entries: held }) => (principal.entry === "stdio" ? [[principal.profile, { ...selection, entries: held.filter((entry) => entry.kind === "account" && entry.account === account) }]] : [])));
  };
  const cleared = () => until(async () => !JSON.stringify(entries()["named"]).includes(account));
  return { root, browser, time, engine, account, left, disconnected, deleted, entries, cleared };
};

const settled = async (target: Endpoint, account: string) => {
  const { limits } = Schema.decodeUnknownSync(Revised)(await callAction(target, "limit show", { account }));
  const day = limits.find(({ key }) => key === "day");
  if (day === undefined) throw new Error("The account has no limit for a day.");
  await callAction(target, "limit set", { account, key: "day", limit: day.configured.limit - 1, expectedRevision: day.configured.revision });
  const { revision } = Object(await callAction(target, "schedule show", { account }));
  await callAction(target, "schedule set", { account, rules: [{ rule: { weekdays: ["monday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 1, anchor: "2026-12-28" } }], expectedRevision: revision });
};

test("a deletion takes the times and the limits that the person set for the account and its rights, keeps an assistant out that was kept out, and leaves another account as it is", async () => {
  const { root, engine, account, left, disconnected, deleted, entries, cleared } = await world("settings", settled);
  await grantOver(engine.target, readingOnly);
  await disconnected();
  const answer = await deleted();
  const isCleared = await cleared();
  const rights = entries();
  await grantOver(engine.target, { ...readingOnly, selection: { kind: "allAccounts", defaultLevel: "readWrite" } });
  const widened = entries()["silent"];
  await engine.stop();
  const own = (of: string) => withSettings(root, ({ limits, schedule }) => Effect.all({ limits: Effect.map(limits.receipts(of), (rows) => rows.length), rules: Effect.map(schedule.show(of), ({ rules }) => rules.length) }));
  expect({ state: Reflect.get(Object(answer), "state"), isCleared, rights, widened, own: [await own(account), await own(left)] }).toEqual({
    state: "erased",
    isCleared: true,
    rights: {
      default: expect.anything(),
      wide: { kind: "allAccounts", defaultLevel: "readWrite", entries: [] },
      named: { kind: "namedAccounts", entries: [] },
      blocked: { kind: "allAccounts", defaultLevel: "readWrite", entries: [entryOf(account, "none")] },
      silent: { kind: "allAccounts", defaultLevel: "read", entries: [] },
    },
    widened: { kind: "allAccounts", defaultLevel: "readWrite", entries: [entryOf(account, "none")] },
    own: [{ limits: 0, rules: 0 }, { limits: 1, rules: 1 }],
  });
}, 60_000);

test("an assistant that was kept out of an account gets the same answer to every action on it after the deletion as before", async () => {
  const { engine, account, disconnected, deleted, cleared } = await world("blocked");
  const { outcome, tools } = await assistantAt(engine.target, "blocked");
  const [limit, attempt] = [{ account, key: "day" }, { tool: "send_message", account }];
  const inputs: Parameters<typeof outcome>[1] & Readonly<Record<string, Parameters<typeof outcome>[1]>> = {
    ownmcp_account_pause: { account },
    ownmcp_account_resume: { account },
    ownmcp_account_disconnect: { account },
    ownmcp_account_label: { account, label: "Work" },
    ownmcp_account_connect: { account },
    ownmcp_attempt_show: { ...attempt, intentId: "i-1" },
    ownmcp_attempt_list: attempt,
    ownmcp_attempt_check: { ...attempt, intentId: "i-1" },
    ownmcp_schedule_show: { account },
    ownmcp_schedule_set: { account, rules: [], expectedRevision: "0" },
    ownmcp_schedule_off: { account, expectedRevision: "0" },
    ownmcp_limit_show: { account },
    ownmcp_limit_set: { ...limit, limit: 1, expectedRevision: "0" },
    ownmcp_activity_list: { account },
    ownmcp_event_read: { account, after: "0" },
    ownmcp_feed_snapshot: { account },
    send_message: { account, conversation: "c-1", text: "hi", intentId: "i-1" },
  };
  const named = (await tools()).flatMap((tool) => {
    const name = String(Reflect.get(tool, "name"));
    return name.startsWith("ownmcp_") && JSON.stringify(Reflect.get(tool, "inputSchema")).includes('"account":{') ? [name] : [];
  });
  const answers = async () => {
    const all: Record<string, unknown> = {};
    for (const [name, input] of Object.entries(inputs)) all[name] = await outcome(name, input);
    return all;
  };
  await disconnected();
  const before = await answers();
  await deleted();
  const isCleared = await cleared();
  expect({ isCleared, denied: Object.keys(before).filter((name) => before[name] === "GrantDenied"), unlisted: before["send_message"], missing: named.filter((name) => !(name in inputs)), before, after: await answers() }).toEqual({ isCleared: true, denied: Object.keys(inputs).filter((name) => name !== "send_message"), unlisted: -32602, missing: ["ownmcp_settings_show"], before, after: before });
}, 60_000);

test("rights that could not be saved after a deletion let no call through and are gone after the next start", async () => {
  const { root, browser, time, engine, account, disconnected, deleted, entries, cleared } = await world("unsaved");
  const send = async (target: Endpoint) => {
    const answers: Array<unknown> = [];
    for (const profile of ["wide", "named"]) answers.push(await (await assistantAt(target, profile)).outcome("send_message", { account, conversation: "c-1", text: "hi", intentId: "i-1" }));
    return answers;
  };
  const rename = promises.rename;
  const tried: Array<unknown> = [];
  const refusal = spyOn(promises, "rename").mockImplementation(async (from, to) => {
    if (path.basename(String(to)) !== "profiles.json") return rename(from, to);
    tried.push(to);
    throw new Error("no more renames");
  });
  const before = entries();
  await disconnected();
  await deleted();
  const isTried = await until(async () => tried.length > 0);
  const unsaved = { rights: entries(), answers: await send(engine.target) };
  await closeAll();
  await engine.stop();
  refusal.mockRestore();
  const next = await connectEngineAt(root, browser, { clock: time.clock });
  stopping.push(next.stop);
  const answers = await send(next.target);
  expect({ isTried, unsaved, answers, isCleared: await cleared() }).toEqual({ isTried: true, unsaved: { rights: before, answers: [-32602, -32602] }, answers: [-32602, -32602], isCleared: true });
}, 60_000);

test("30 days after the deletion an old intent id, an old attempt id and the list of writes tell the time of the deletion to the assistant that wrote there alone, nothing to one that never did, and are denied to one that has no access", async () => {
  const { engine, account, disconnected, deleted, time, cleared } = await world("lapsed");
  const sent = { account, conversation: "c-1", text: "Lunch-at-noon" };
  const attempt = (intentId: string) => ({ tool: "send_message", account, intentId });
  const [wide, named, silent] = [await assistantAt(engine.target, "wide"), await assistantAt(engine.target, "named"), await assistantAt(engine.target, "silent")];
  const first = [await wide.outcome("send_message", { ...sent, intentId: "wide" }), await named.outcome("send_message", { ...sent, conversation: "c-2", intentId: "named" }), await wide.outcome("send_message", { ...sent, text: "lost", intentId: "lost" })];
  const writes = async () => decodeWrites(await callAction(engine.target, "activity writes", { account })).writes;
  const ids = (await writes()).map(({ attemptId }) => ({ attemptId }));
  await disconnected();
  const before = time.clock.currentTimeMillisUnsafe();
  await deleted();
  const after = time.clock.currentTimeMillisUnsafe();
  const isCleared = await cleared();
  const kept = (await writes()).map(({ state }) => state);
  await time.pass(days(30) + 1);
  const isGone = await until(async () => (await writes()).length === 0);
  const shown = await wide.outcome("ownmcp_attempt_show", attempt("wide"));
  const since = Date.parse(String(Reflect.get(Object(shown), "journalSince")));
  const byId: Record<string, unknown> = {};
  for (const [name, { outcome }] of Object.entries({ wide, named, silent })) byId[name] = [...new Set((await Promise.all(["ownmcp_attempt_show", "ownmcp_attempt_check"].flatMap((tool) => ids.map((id) => outcome(tool, id))))).map((answer) => JSON.stringify(answer)))].map((answer) => JSON.parse(answer));
  const lists: Array<readonly [string, unknown]> = [];
  for (const profile of ["wide", "named", "silent", "blocked"]) lists.push([profile, await (await assistantAt(engine.target, profile)).outcome("ownmcp_attempt_list", { tool: "send_message", account })]);
  expect({ first: first.map((answer) => typeof answer), isCleared, kept, isGone, shown, byId, listed: Object.fromEntries(lists), inTime: since >= before && since <= after, named: await named.outcome("ownmcp_attempt_show", attempt("named")), silent: await silent.outcome("ownmcp_attempt_show", attempt("wide")) }).toEqual({
    first: ["object", "object", "string"],
    isCleared: true,
    kept: ["maybe_committed", "committed", "committed"],
    isGone: true,
    shown: { state: "absent", journalSince: expect.any(String) },
    byId: { wide: [shown], named: ["GrantDenied"], silent: [{ state: "absent" }] },
    listed: { wide: { attempts: [], journalSince: Reflect.get(Object(shown), "journalSince") }, named: "GrantDenied", silent: { attempts: [] }, blocked: "GrantDenied" },
    inTime: true,
    named: "GrantDenied",
    silent: { state: "absent" },
  });
}, 60_000);
