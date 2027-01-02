import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Effect } from "effect";
import { registrationsFile, registrationsMarker } from "../../src/mirror-layout.ts";
import { scratch } from "../harness.ts";
import { enrolled, enrolmentOf, fixtureSite, grantOver, integration, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { closeRoutes, onEnd, until, within } from "./harness.ts";
import { moving } from "./issuer.ts";
import { assistantOf } from "./sdk-client.ts";
import { answerTo, breakable, claimsOf, conversation, heldGate, heldSite, levelled, message, otherOwner, outcomeOf, read, registrationOf, resultOf, routeOpenedBeside, running, sent, servedAt, silentClient } from "./served.ts";
import { refusalOf } from "./sign-in.ts";

afterEach(closeRoutes);

test("an engine without the route opens no port and makes neither the store, its marker nor its key", async () => {
  const serve = spyOn(Bun, "serve");
  onEnd(async () => serve.mockRestore());
  const root = scratch("served-without");
  await seedAccounts(root);
  const fixture = platformAt(root);
  const target = testEndpoint(scratch("served-endpoint"));
  const daemon = runDaemon(fixture.place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease));
  await daemon.announced;
  const answer = outcomeOf(await (await mcpAt(target, "default")).called("get_conversation", conversation));
  await routeOpenedBeside();
  await daemon.stop();
  expect({ answer, served: serve.mock.calls.length, keys: fixture.createdKeys().filter((key) => key.startsWith("issuer/")), files: [registrationsFile(root), registrationsMarker(root)].filter((file) => fs.existsSync(file)) }).toEqual({ answer: read, served: 1, keys: [], files: [] });
});

test("the clock of a served engine is set forward only after the running reads, which give their own answers", async () => {
  const site = heldSite();
  const engine = await servedAt({ executor: site.executor });
  await engine.switchOn();
  const { access } = await engine.signedIn();
  const reading = await engine.calling(access, "get_conversation", conversation);
  await site.reach(1, 0);
  const before = engine.time.clock.currentTimeMillisUnsafe();
  const later = engine.time.later(61_000);
  await Bun.sleep(0);
  const during = engine.time.clock.currentTimeMillisUnsafe() - before;
  site.read.open();
  const answer = await answerTo(reading);
  await later;
  expect({ during, answer, after: engine.time.clock.currentTimeMillisUnsafe() - before }).toEqual({ during: 0, answer: read, after: 61_000 });
});

describe("the end of one registration", () => {
  test("by client remove ends its listen at once and its calls after their grace, while another registration and a local assistant go on", async () => {
    const site = heldSite();
    const engine = await servedAt({ executor: site.executor });
    await engine.switchOn();
    const [A, B] = [await engine.signedIn(), await engine.signedIn()];
    const ofA = await running(engine, A.access);
    const early = ofA.listening.ended().then(() => [ofA.reading, ofA.writing].map(({ state }) => state.text.includes('"id":1')));
    const [listening, reading, local] = [await engine.listening(B.access), await engine.calling(B.access, "get_conversation", conversation), await engine.local()];
    const locally = local.called("get_conversation", conversation);
    await site.reach(3, 1);
    await engine.action("client remove", { registration: A.id });
    const refused = await engine.called(A.access, "whoami", { account: "a" });
    const cut = [await answerTo(ofA.reading), await answerTo(ofA.writing)];
    await until(() => engine.registriesOf(A.id) === 0);
    site.read.open();
    site.write.open();
    expect({ early: await early, error: ofA.listening.state.text.includes("error"), refused: refused.status, cut, others: [await answerTo(reading), outcomeOf(await locally)], open: !listening.isEnded() }).toEqual({
      early: [false, false],
      error: false,
      refused: 401,
      cut: ["GrantDenied", "OutcomeUnknown"],
      others: [read, read],
      open: true,
    });
    await engine.stop();
    expect((await claimsOf(engine.root)).filter(([operation]) => operation === "sendMessage")).toEqual([["sendMessage", "settled", "committed"]]);
  });

  test("by a changed owner ends the listens and the calls of every registration, and a local assistant goes on", async () => {
    const site = heldSite();
    const engine = await servedAt({ executor: site.executor });
    const first = await engine.switchOn();
    const [A, B] = [await engine.signedIn(), await engine.signedIn()];
    const ofA = await running(engine, A.access);
    const [listening, local] = [await engine.listening(B.access), await engine.local()];
    const locally = local.called("get_conversation", conversation);
    await site.reach(2, 1);
    await engine.switchOn(otherOwner);
    await Promise.all([ofA.listening.ended(), listening.ended()]);
    const cut = [await answerTo(ofA.reading), await answerTo(ofA.writing)];
    site.read.open();
    site.write.open();
    engine.use(first);
    expect({ cut, locally: outcomeOf(await locally), status: (await engine.called(A.access, "whoami")).status }).toEqual({ cut: ["GrantDenied", "OutcomeUnknown"], locally: read, status: 401 });
  });

  test("refuses a write that waits at the gate meanwhile, and the journal holds no sent write", async () => {
    const engine = await servedAt();
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const { waiting, release } = await heldGate(engine, id);
    const writing = await engine.calling(access, "send_message", message);
    await waiting(1);
    await engine.action("client remove", { registration: id });
    release();
    expect({ answer: await answerTo(writing), mutations: engine.site.mutations() }).toEqual({ answer: "GrantDenied", mutations: 0 });
    await engine.stop();
    expect((await claimsOf(engine.root)).filter(([operation]) => operation === "sendMessage")).toEqual([]);
  });
});

test("a call that still sends its body gets 503 while the store cannot be read, and its token works afterwards", async () => {
  const { state, fixture } = breakable();
  const engine = await servedAt({ fixture });
  await engine.switchOn();
  const [A, B] = [await engine.signedIn(), await engine.signedIn()];
  const late = await engine.calling(B.access, "whoami", { account: "a" }, 1);
  await until(() => engine.registriesOf(B.id) === 1);
  state.read = true;
  await engine.action("client remove", { registration: A.id }).catch(() => undefined);
  late.finish();
  const during = [await late.status(), (await engine.called(B.access, "whoami", { account: "a" })).status];
  delete state.read;
  expect({ during, after: (await engine.called(B.access, "whoami", { account: "a" })).status }).toEqual({ during: [503, 503], after: 200 });
});

describe("the lists of a registration", () => {
  test("hold no action of desktop control at any level of its grant, and its open listen hears each change", async () => {
    const engine = await servedAt();
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const listening = await engine.listening(access);
    const lists = [await engine.toolsOf(access)];
    const none: Grant = { ...levelled(id, "none"), selection: { kind: "namedAccounts" } };
    for (const [count, grant] of [levelled(id, "read"), none, levelled(id, "readWrite")].entries()) {
      await grantOver(engine.target, grant, ["a"]);
      if (count > 0) await listening.heard(count);
      lists.push(await engine.toolsOf(access));
    }
    const local = await (await engine.local()).listed();
    expect({ controlled: lists.map((names) => names.includes("ownmcp_settings_set")), reads: lists.map((names) => names.includes("whoami")), local: local.includes("ownmcp_settings_set") }).toEqual({ controlled: [false, false, false, false], reads: [true, true, false, true], local: true });
    expect((await engine.called(access, "ownmcp_settings_set", { autostart: true })).body.error.code).toBe(-32602);
  });
});

test("the route goes off and on: every path answers 503 at once, a call ends after its grace, a client that reads nothing holds nothing up, and the old tokens and No access on one account stay", async () => {
  const site = heldSite();
  const silent = silentClient();
  const time = moving(1_000);
  const engine = await servedAt({ toolbox: silent.toolbox, executor: site.executor, accounts: ["a", "b"], time });
  const first = await engine.switchOn();
  const { id, access, refresh } = await engine.signedIn();
  const grant: Grant = { ...levelled(id, "readWrite"), entries: [{ kind: "account", account: "b", integration, level: "none", exceptions: [] }] };
  await grantOver(engine.target, grant, ["a", "b"]);
  const saved = await engine.action("client access", { principal: grant.principal });
  await silent.connect(engine, access);
  const ofA = await running(engine, access);
  await site.reach(1, 1);
  const off = first.switchOff();
  await ofA.listening.ended();
  const during = [(await engine.called(access, "whoami", { account: "a" })).status, (await engine.refresh(id, refresh)).status, (await engine.registering()).status];
  time.later(1_999);
  await Bun.sleep(1_100);
  const early = [ofA.reading, ofA.writing].map(({ state }) => state.text.includes('"id":1'));
  time.later(1);
  const cut = [await answerTo(ofA.reading), await answerTo(ofA.writing)];
  await within(off, 10_000);
  await engine.switchOn();
  site.read.open();
  site.write.open();
  const [open, closed] = [await engine.called(access, "whoami", { account: "a" }), await engine.called(access, "whoami", { account: "b" })];
  expect({ during, early, cut, open: open.status, refreshed: (await engine.refresh(id, refresh)).status, closed: resultOf(closed), access: await engine.action("client access", { principal: grant.principal }) }).toEqual({ during: [503, 503, 503], early: [false, false], cut: ["GrantDenied", "OutcomeUnknown"], open: 200, refreshed: 200, closed: "GrantDenied", access: saved });
});

test("a refresh token that comes back after a minute ends the listen, and a new sign-in keeps the grant and a recording that the person turned off", async () => {
  const engine = await servedAt({ accounts: ["a", "b"] });
  await engine.switchOn();
  const { id, refresh } = await engine.signedIn();
  const registration = registrationOf(id);
  const grant: Grant = {
    ...levelled(id, "readWrite"),
    entries: [
      { kind: "account", account: "a", integration, level: "none", exceptions: [] },
      { kind: "account", account: "b", integration, level: "read", exceptions: ["whoami"] },
    ],
  };
  await grantOver(engine.target, grant, ["a", "b"]);
  await Effect.runPromise(engine.store.turn(registration, { recording: false }));
  const saved = await engine.action("client access", { principal: grant.principal });
  const next = await engine.refresh(id, refresh);
  const listening = await engine.listening(next.body.access_token);
  await engine.time.later(61_000);
  const reused = (await engine.refresh(id, refresh)).status;
  await listening.ended();
  const again = await engine.signedIn(id);
  const open = await engine.listening(again.access);
  const denied = outcomeOf((await engine.called(again.access, "whoami", { account: "b" })).body);
  const held = await Effect.runPromise(engine.store.find(registration));
  expect({ reused, open: !open.isEnded(), denied, access: await engine.action("client access", { principal: grant.principal }), switches: held._tag === "Some" ? [held.value.rights?.desktopControl, held.value.rights?.recording] : undefined }).toEqual({ reused: 400, open: true, denied: "GrantDenied", access: saved, switches: [false, false] });
});

describe("a route that goes off and on within a minute", () => {
  const signedInWithCode = async () => {
    const engine = await servedAt();
    const { switchOff } = await engine.switchOn();
    const { id, refresh } = await engine.signedIn();
    const { body } = await engine.refresh(id, refresh);
    const code = await engine.authorize(id);
    await switchOff();
    return { engine, id, refresh, code, body };
  };

  test("gives the answer to a repeated refresh again, gives one pair to the next refresh and its repetition, and takes a code from before, also after three times", async () => {
    const { engine, id, refresh, code, body } = await signedInWithCode();
    for (let times = 0; times < 2; times += 1) await (await engine.switchOn()).switchOff();
    await engine.switchOn();
    const again = (await engine.refresh(id, refresh)).body;
    const [next, repeated] = [await engine.refresh(id, body.refresh_token), await engine.refresh(id, body.refresh_token)];
    expect({ again, isNew: next.body.refresh_token !== body.refresh_token, repeated: repeated.body, exchanged: (await engine.exchange(id, code)).status }).toEqual({ again: body, isNew: true, repeated: next.body, exchanged: 200 });
  });

  for (const end of ["client remove", "a closed family", "a changed owner"] as const)
    test(`does neither after ${end} in between`, async () => {
      const { engine, id, refresh, code } = await signedInWithCode();
      if (end === "client remove") await engine.action("client remove", { registration: id });
      if (end === "a closed family") await Effect.runPromise(engine.store.close(registrationOf(id)));
      await engine.switchOn(end === "a changed owner" ? otherOwner : undefined);
      expect([refusalOf(await engine.refresh(id, refresh)), refusalOf(await engine.exchange(id, code))]).toEqual(Array(2).fill([400, "invalid_grant"]));
    });

  test("gives no answer to a repeated refresh again once its token was revoked in between", async () => {
    const { engine, id, refresh, body } = await signedInWithCode();
    await Effect.runPromise(engine.store.revoke(registrationOf(id), body.access_token));
    await engine.switchOn();
    expect({ again: refusalOf(await engine.refresh(id, refresh)), next: (await engine.refresh(id, body.refresh_token)).status }).toEqual({ again: [400, "invalid_grant"], next: 200 });
  });
});

test("a revoked access token is refused, and a closed family ends the listen of its next token alone", async () => {
  const site = heldSite();
  const engine = await servedAt({ executor: site.executor });
  await engine.switchOn();
  const { id, access, refresh } = await engine.signedIn();
  const revoked = (await engine.revoke(id, access)).status;
  const refused = (await engine.called(access, "whoami")).status;
  const next = await engine.refresh(id, refresh);
  const listening = await engine.listening(next.body.access_token);
  await grantOver(engine.target, levelled(id, "read"), ["a"]);
  await listening.heard(1);
  await engine.time.later(61_000);
  const reading = await engine.calling(next.body.access_token, "get_conversation", conversation);
  await site.reach(1, 0);
  const open = !listening.isEnded();
  const reused = (await engine.refresh(id, refresh)).status;
  await listening.ended();
  await Bun.sleep(3_000);
  site.read.open();
  expect({ revoked, refused, open, reused, answer: await answerTo(reading) }).toEqual({ revoked: 200, refused: 401, open: true, reused: 400, answer: read });
});

test("a write that ends within the grace of a route that goes off gives its own answer", async () => {
  const site = heldSite();
  const time = moving(1_000);
  const engine = await servedAt({ executor: site.executor, time });
  const { switchOff } = await engine.switchOn();
  const { access } = await engine.signedIn();
  const writing = await engine.calling(access, "send_message", message);
  await site.reach(0, 1);
  const off = switchOff();
  const during = await engine.called(access, "whoami", { account: "a" }).then(({ status }) => status, () => "no answer");
  time.later(1_999);
  await Bun.sleep(1_100);
  site.write.open();
  expect({ during, answer: await answerTo(writing) }).toEqual({ during: 503, answer: sent });
  await off;
});

test("the MCP client signs in, hears a changed grant, and loses its access at client remove", async () => {
  const engine = await servedAt();
  await engine.switchOn();
  const assistant = assistantOf(() => engine.route().port, { name: "get_conversation", arguments: conversation });
  const signedIn = await assistant.signIn();
  let heard = 0;
  const { peer } = await assistant.connecting(() => void (heard += 1));
  const answer = (await peer.callTool({ name: "get_conversation", arguments: conversation })).structuredContent;
  const id = assistant.client() ?? "";
  await grantOver(engine.target, { ...levelled(id, "none"), selection: { kind: "namedAccounts" } }, ["a"]);
  await until(() => heard > 0, 20_000);
  const { tools } = await peer.listTools();
  await engine.action("client remove", { registration: id });
  const refused = await peer.callTool({ name: "ownmcp_attempt_list", arguments: { tool: "send_message", account: "a" } }).then(() => "answered", () => "refused");
  expect({ signedIn, answer, platform: tools.filter(({ name }) => !name.startsWith("ownmcp_")), refused }).toEqual({ signedIn: true, answer: read, platform: [], refused: "refused" });
});

test("the log holds no address, name, login, code or token over a sign-in, a call, a removal and a store that cannot be read", async () => {
  const { state, fixture } = breakable();
  const engine = await servedAt({ fixture });
  await engine.switchOn();
  const [A, B] = [await engine.signedIn(), await engine.signedIn()];
  await engine.called(A.access, "whoami", { account: "a" });
  await engine.called("secret-token-wrong", "whoami");
  await engine.action("client remove", { registration: A.id });
  state.read = true;
  await engine.action("client group", { registration: B.id, desktopControl: false }).catch(() => undefined);
  const failed = (await engine.called(B.access, "whoami", { account: "a" })).status;
  await engine.switchOn(otherOwner);
  await engine.stop();
  const secrets = ["secret-", ...[A, B].flatMap(({ id, access, refresh }) => [id, access, refresh])];
  expect({ failed, lines: engine.logs.filter((line) => secrets.some((secret) => line.includes(secret))) }).toEqual({ failed: 503, lines: [] });
});
