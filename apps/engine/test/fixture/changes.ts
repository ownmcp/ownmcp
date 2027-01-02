import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { fixedPorts, type Turn } from "../../../../fixtures/site/site.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { callAction, errorClassOf } from "../platform-engine.ts";
import { signedInSites } from "../signed-in-site.ts";

const origin = `http://127.0.0.1:${fixedPorts.transport}`;
const text = { type: "string" };
const filled = { type: "string", minLength: 1 };
const objectOf = (required: ReadonlyArray<string>, properties: object) => ({ type: "object", properties, required });
const named = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, { from: "input", field: name }]));
const reads = { effect: "read", class: "read", weight: 1, route: "api" };
const writes = { effect: "write", class: "changes", weight: 1, route: "send", condition: "exclusive_session" };
const token = { from: "unique", as: "uuid" };
const name = { join: ["#/firstName", "#/lastName"] };
const asked = ["answers", "holds", "lang", "delay"];

const row = { select: "main li", link: "/applying/jobs/{job}/" };

const recipe = siteRecipeWith({
  "operations.personNow": {
    origin, method: "GET", path: "/changing/people/{person}", input: objectOf(["person"], { person: filled }), request: { slots: named("person") },
    projection: { id: "#/id", member: "#/memberId", name }, output: { schema: objectOf(["id", "member", "name"], { id: text, member: text, name: text }) }, ...reads,
  },
  "operations.sendNow": {
    origin, method: "POST", path: "/changing/messages", input: objectOf(["person", "name", "text"], { person: filled, name: text, text }),
    request: {
      headers: { "x-csrf-token": "{csrf}" },
      body: { kind: "json", value: { to: "{member}", text: "{text}", originToken: "{token}" } },
      slots: { ...named("text"), member: { from: "role", role: "live", field: "member" }, csrf: { from: "auth", value: "csrf" }, token },
    },
    projection: { id: "#/id" }, output: { schema: objectOf(["id"], { id: text }) }, ...writes,
    outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "member" }, "#/originToken": { from: "unique", slot: "token" } }, outcome: "committed" }],
  },
  "operations.inviteNow": {
    origin, method: "POST", path: "/changing/invitations", input: objectOf(["person", "name"], { person: filled, name: text }),
    request: { headers: { "x-csrf-token": "{csrf}" }, body: { kind: "json", value: { to: "{member}" } }, slots: { member: { from: "role", role: "live", field: "member" }, csrf: { from: "auth", value: "csrf" } } },
    projection: { to: "#/to" }, output: { schema: objectOf(["to"], { to: text }) }, ...writes,
    outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "member" } }, outcome: "committed" }],
  },
  "presses.archive": {
    origin, path: "/applying/tracker", language: "en", effect: "write", class: "changes", weight: 1, route: "pages",
    input: objectOf(["job", "title"], { job: filled, title: filled, ...Object.fromEntries(asked.map((one) => [one, text])) }),
    request: { query: asked.map((one) => ({ name: one, value: `{${one}}` })), slots: named(...asked) },
    row, compare: [{ select: "h3", input: "title" }], open: [{ select: `button[aria-haspopup="menu"]` }], submit: { select: `[role="menuitem"]`, text: ["Archive"] },
    proof: { path: "/applying/tracker", query: [{ name: "stage", value: "archived" }], shows: { row } },
  },
  "presses.follow": {
    origin, path: "/reading/people/{person}", language: "en", effect: "write", class: "changes", weight: 1, route: "pages",
    input: objectOf(["person", "name", "delay"], { person: filled, name: filled, delay: filled }), request: { query: [{ name: "delay", value: "{delay}" }], slots: named("person", "delay") },
    compare: [{ select: "main h1", input: "name" }], open: [{ select: "main summary" }], submit: { select: "main button" }, proof: { path: "/reading/people/{person}", shows: { select: "main h1" } },
  },
  "pages.person": {
    origin: `http://127.0.0.1:${fixedPorts.origin}`, path: "/reading/people/{person}", input: objectOf(["person"], { person: filled, delay: text }), request: { query: [{ name: "delay", value: "{delay}" }], slots: named("person", "delay") },
    class: "read", route: "pages", weight: 1, page: { regions: { main: { select: "main", characters: 10_000 } } },
  },
  "tools.send_now": { description: "Sends a message to a person.", task: { kind: "write", live: { operation: "personNow", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }], to: "member" }] }, write: "sendNow", message: { text: "text", read: "list_messages" } } },
  "tools.invite_now": { description: "Invites a person.", task: { kind: "write", live: { operation: "personNow", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }] }] }, write: "inviteNow" } },
  "tools.archive_job": { description: "Archives a job.", task: { kind: "press", press: "archive" } },
  "tools.follow_person": { description: "Follows a person.", task: { kind: "press", press: "follow" } },
  "tools.read_person": { description: "Reads the page of a person.", task: { kind: "page", page: "person" } },
  "limits.routes.pages": { perMinute: 1_000 },
  "limits.classes.changes": { window: "utcDay", recommended: 100, maximum: 200 },
});

type Input = { readonly [key: string]: string };

const signedInTo = signedInSites(recipe);
const tamsin = { person: "tamsin-vale", name: "Tamsin Vale-Okeke" };
const bram = { person: "bram-tollund", name: "Bram Tollundsen" };
const planner = { job: "4100000001", title: "Route Planner" };
const welder = { job: "4100000002", title: "Hull Welder" };
const hello = { ...tamsin, text: "Hello" };
const fieldOf = (value: unknown, ...keys: ReadonlyArray<string>) => keys.reduce<unknown>((held, key) => (held === undefined || held === null ? undefined : Reflect.get(Object(held), key)), value);
const minuteLater = () => Bun.sleep(61_000);

const worldOf = async (label: string, profiles?: ReadonlyArray<string>) => {
  const world = await signedInTo(`changes-${label}`, profiles);
  const { site, call } = world;
  await call("whoami");
  const assistantOf = async (profile: string) => {
    const asks = await world.assistant(profile, "readWrite");
    const changing = (tool: string) => async (input: Input, intentId?: string) => {
      const reply = await asks(tool, { ...input, ...(intentId === undefined ? {} : { intentId }) });
      return errorClassOf(reply) ?? fieldOf(reply.result, "structuredContent", "state") ;
    };
    const agreedTo = async (tool: string, input: Input) => {
      const repeatOf = fieldOf((await asks(tool, input)).result, "_meta", "ownmcp/error", "nextAction", "repeatOf");
      return errorClassOf(await asks(tool, { ...input, repeatOf: String(repeatOf) })) ?? "done";
    };
    return { agreedTo, send: changing("send_now"), invite: changing("invite_now"), archive: changing("archive_job"), follow: changing("follow_person"), attempts: async (tool: string) => fieldOf((await asks("ownmcp_attempt_list", { tool })).result, "structuredContent", "attempts", "length") };
  };
  return {
    ...world,
    plan: (...turns: ReadonlyArray<Turn>) => Effect.runPromise(site.changing.plan(...turns)),
    sends: () => Effect.runPromise(site.changing.counts("send")),
    invites: () => Effect.runPromise(site.changing.counts("invite")),
    ...(await assistantOf("default")),
    assistantOf,
    archived: async () => (await Effect.runPromise(site.applied)).archived,
    pressed: async ({ job }: { readonly job: string }) => (await world.arrived(`/applying/jobs/${job}/archived`)).length,
    stall: async (stalled: string) => {
      const { reached, release } = await Effect.runPromise(site.stall(stalled));
      return { reached: () => Effect.runPromise(reached), release: () => Effect.runPromise(release) };
    },
  };
};

describe("a message to a person", () => {
  test("arrives once if two assistants send the same text at the same time, and another person gets their own", async () => {
    const { send, sends, assistantOf } = await worldOf("together", ["default", "second"]);
    const other = await assistantOf("second");
    const [own, others, bramToo] = await Promise.all([send(hello), other.send(hello), send({ ...bram, text: "Hello" })]);
    expect({ same: [own, others].toSorted(), bramToo, sends: await sends() }).toEqual({ same: ["AttemptHeld", "done"], bramToo: "done", sends: { requests: 2, effects: 2, repeats: 0 } });
  }, 120_000);

  test("is not sent if the site has another name for the person, also when two people swapped their addresses", async () => {
    const { send, sends, site } = await worldOf("names");
    const wrong = await send({ ...hello, name: bram.name });
    await Effect.runPromise(site.changing.swapPeople(tamsin.person, bram.person));
    expect({ wrong, swapped: await send(hello), sends: (await sends()).requests }).toEqual({ wrong: "RecipientMismatch", swapped: "RecipientMismatch", sends: 0 });
  }, 120_000);

  test("carries the same token whenever Chrome repeats the request, in one attempt", async () => {
    const { send, sends, plan, attempts } = await worldOf("repeated");
    await plan({ call: "send", answers: "lost-and-repeated", arrives: "at-once" });
    await send(hello);
    const { requests, repeats } = await sends();
    expect({ repeats, attempts: await attempts("send_now") }).toEqual({ repeats: requests - 1, attempts: 1 });
  }, 120_000);
});

test("a change that arrived stays unclear if the site refuses the second copy that Chrome sends, and the next call sends nothing", async () => {
  const { send, sends, invite, invites, plan } = await worldOf("second-copy");
  await plan(...(["send", "invite"] as const).flatMap((call): Turn[] => [{ call, answers: "lost-and-repeated", arrives: "at-once" }, { call, answers: "refused" }]));
  const outcomes = [await send(hello), await send(hello), await invite(bram), await invite(bram)];
  expect({ outcomes, sends: await sends(), invites: await invites() }).toEqual({
    outcomes: ["OutcomeUnknown", "AttemptOpen", "OutcomeUnknown", "OutcomeUnknown"],
    sends: { requests: 2, effects: 1, repeats: 1 },
    invites: { requests: 2, effects: 1, repeats: 0 },
  });
}, 120_000);

describe("a tracked job that is archived", () => {
  test("is pressed once and proven, and a page with another title or language is left alone", async () => {
    const { archive, archived, pressed } = await worldOf("archived");
    const other = [await archive({ ...welder, title: planner.title }), await archive({ ...welder, lang: "de" })];
    const done = await archive(planner);
    expect({ other, done, archived: await archived(), pressed: [await pressed(planner), await pressed(welder)] }).toEqual({ other: ["RecipientMismatch", "LanguageUnsupported"], done: "done", archived: [planner.job], pressed: [1, 0] });
  }, 120_000);

  test("is pressed to the end when the person pauses the account after the press, and not at all before", async () => {
    const { engine, account, call, openPage, archive, archived, pressed, stall } = await worldOf("paused");
    const pausing = (to: "pause" | "resume") => callAction(engine.target, `account ${to}`, { account });
    const { reached, release } = await stall("archived-before");
    const running = archive({ ...planner, holds: "before" });
    await reached();
    const pause = pausing("pause");
    await Bun.sleep(1_000);
    await release();
    const done = await running;
    await pause;
    await pausing("resume");
    await call("whoami");
    const reading = call("read_person", { person: tamsin.person, delay: "12000" });
    await openPage("/reading/");
    const waiting = archive(welder);
    await Bun.sleep(1_000);
    await pausing("pause");
    expect({ done, waiting: await waiting, reading: await reading, archived: await archived(), pressed: await pressed(welder) }).toEqual({ done: "done", waiting: "AccountPaused", reading: "AccountPaused", archived: [planner.job], pressed: 0 });
  }, 120_000);

  test("ends at once when the person pauses the account while its page loads", async () => {
    const { engine, account, openPage, follow } = await worldOf("loading");
    const running = follow({ ...tamsin, delay: "12000" });
    await openPage("/reading/");
    const from = Date.now();
    await callAction(engine.target, "account pause", { account });
    expect({ answer: await running, soon: Date.now() - from < 5_000 }).toEqual({ answer: "AccountPaused", soon: true });
  }, 120_000);

  test("is pressed to the end before the sign-in window opens", async () => {
    const { engine, account, watch, windowOf, signedOut, archive, stall } = await worldOf("window");
    const { reached, release } = await stall("archived-before");
    const running = archive({ ...planner, holds: "before" });
    await reached();
    const isStopped = () => watch.watched()[pressing]?.stopped;
    const pressing = watch.watched().length - 1;
    await signedOut();
    const opening = engine.start({ account });
    await Bun.sleep(2_000);
    const during = isStopped();
    await release();
    const done = await running;
    await windowOf(await opening);
    expect({ during, done, after: isStopped() }).toEqual({ during: false, done: "done", after: true });
  }, 120_000);

  test("waits for a page that is being read, in one second tab at a time", async () => {
    const { call, archive, left } = await worldOf("turns");
    let isOver = false;
    const both = Promise.all([call("read_person", { person: tamsin.person, delay: "2000" }), archive(planner)]).finally(() => (isOver = true));
    let most = 0;
    while (!isOver) most = Math.max(most, (await left()).length);
    expect({ done: (await both)[1], most }).toEqual({ done: "done", most: 1 });
  }, 120_000);
});

test("a change without an answer stays at one a minute later, until the person says yes", async () => {
  const { watch, site, plan, send, sends, archive, archived, pressed, stall, agreedTo } = await worldOf("lost");
  await Effect.runPromise(site.changing.dropRepeats);
  await plan({ call: "send", answers: "lost", arrives: "at-once" });
  const ignored = { ...planner, answers: "ignored" };
  const first = [await send(hello), await archive(ignored)];
  const { reached, release } = await stall("archived-before");
  const held = { ...welder, answers: "ignored", holds: "before" };
  const cut = archive(held);
  await reached();
  for (const { pid, stopped } of watch.watched()) if (!stopped) process.kill(pid, "SIGKILL");
  first.push(await cut);
  await release();
  await minuteLater();
  const later = [await send(hello, "new-1"), await archive(ignored, "new-2"), await archive(held, "new-3")];
  const before = { sends: await sends(), ignored: await pressed(planner), held: await pressed(welder) };
  const agreed = [await agreedTo("send_now", hello), await agreedTo("archive_job", ignored)];
  expect({ first, later, before, agreed }).toEqual({
    first: ["OutcomeUnknown", "OutcomeUnknown", "OutcomeUnknown"],
    later: ["AttemptOpen", "AttemptOpen", "AttemptOpen"],
    before: { sends: { requests: 1, effects: 1, repeats: 0 }, ignored: 1, held: 1 },
    agreed: ["done", "OutcomeUnknown"],
  });
  expect({ sends: await sends(), ignored: await pressed(planner), archived: await archived() }).toEqual({ sends: { requests: 2, effects: 1, repeats: 1 }, ignored: 2, archived: [] });
}, 240_000);
