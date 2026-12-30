import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Stream } from "effect";
import { productToolbox } from "../../src/product.ts";
import { scratch } from "../harness.ts";
import { enrolled, enrolmentOf, fixtureSite, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { gate } from "../registered-accounts.ts";
import { closeRoutes, onEnd, raw, until } from "./harness.ts";
import { answerTo, breakable, conversation, heldGate, heldSite, message, otherOwner, outcomeOf, place, read, registeredIn, registrationOf, servedAt } from "./served.ts";
import { owner, signInAt } from "./sign-in.ts";

afterEach(closeRoutes);

describe("a changed owner whose write fails", () => {
  test("ends every listen and refuses a write that waits at the gate, and the owner's own actions go on", async () => {
    const { state, fixture } = breakable();
    const engine = await servedAt({ fixture });
    const first = await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const listening = await engine.listening(access);
    const { waiting, release } = await heldGate(engine, id);
    const writing = await engine.calling(access, "send_message", message);
    await waiting(1);
    state.commit = "before";
    await engine.switchOn(otherOwner);
    await listening.ended();
    release();
    const answer = await answerTo(writing);
    engine.use(first);
    const status = (await engine.called(access, "whoami")).status;
    const listed = registeredIn(await engine.action("client list", {}));
    delete state.commit;
    await engine.rebind(owner);
    expect({ answer, mutations: engine.site.mutations(), status, listed: listed.map(({ clientId }) => clientId), after: (await engine.called(access, "whoami", { account: "a" })).status }).toEqual({ answer: "GrantDenied", mutations: 0, status: 503, listed: [id], after: 200 });
  });

  test("refuses a write that waits at the gate also once the owner is compared again", async () => {
    const { state, fixture } = breakable();
    const engine = await servedAt({ fixture });
    const first = await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const { waiting, release } = await heldGate(engine, id);
    const writing = await engine.calling(access, "send_message", message);
    await waiting(1);
    state.commit = "before";
    await engine.switchOn(otherOwner);
    delete state.commit;
    await engine.rebind(owner);
    release();
    const answer = await answerTo(writing);
    engine.use(first);
    expect({ answer, mutations: engine.site.mutations(), after: (await engine.called(access, "whoami", { account: "a" })).status }).toEqual({ answer: "GrantDenied", mutations: 0, after: 200 });
  });

  test("cuts the calls of the registry that ended alone, once the registration has a new one", async () => {
    const { state, fixture } = breakable();
    const site = heldSite();
    const engine = await servedAt({ fixture, executor: site.executor });
    const first = await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const writing = await engine.calling(access, "send_message", message);
    await site.reach(0, 1);
    state.commit = "before";
    await engine.switchOn(otherOwner);
    delete state.commit;
    await engine.rebind(owner);
    engine.use(first);
    const reading = await engine.calling(access, "get_conversation", conversation);
    await site.reach(1, 1);
    const held = engine.registriesOf(id);
    const cut = await answerTo(writing);
    await until(() => engine.registriesOf(id) === 1);
    site.read.open();
    site.write.open();
    expect({ held, cut, reading: await answerTo(reading) }).toEqual({ held: 2, cut: "OutcomeUnknown", reading: read });
  });
});

test("a listener that cannot open leaves the local assistants served, and its line names the failure alone", async () => {
  const serve = spyOn(Bun, "serve").mockImplementation(() => {
    throw new RangeError("secret-address is taken");
  });
  onEnd(async () => serve.mockRestore());
  const root = scratch("served-closed");
  await seedAccounts(root);
  const target = testEndpoint(scratch("served-endpoint"));
  const daemon = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease), undefined, undefined, undefined, (open) => Effect.andThen(open({ place, owner }), Effect.never));
  onEnd(async () => void (await daemon.stop()));
  await daemon.announced;
  await until(() => daemon.logs.some((line) => line.includes("private network route")), 20_000);
  const answer = outcomeOf(await (await mcpAt(target, "default")).called("get_conversation", conversation));
  const lines = daemon.logs.filter((line) => line.includes("private network route"));
  expect({ answer, lines, secret: daemon.logs.filter((line) => line.includes("secret-")) }).toEqual({ answer: read, lines: [expect.stringContaining("RangeError")], secret: [] });
});

describe("a registration whose registry is still being built", () => {
  test("answers 503 while the owner is not compared, holds no registry, and serves a new sign-in afterwards", async () => {
    const { state, fixture } = breakable();
    const build = gate();
    let builds = 0;
    const toolbox = Effect.map(productToolbox, (made) => ({
      ...made,
      catalog: { ...made.catalog, tools: Stream.unwrap(Effect.suspend(() => ((builds += 1), builds === 1 ? Effect.as(build.wait, made.catalog.tools) : Effect.succeed(made.catalog.tools)))) },
    }));
    const engine = await servedAt({ fixture, toolbox });
    const first = await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const waiting = await engine.calling(access, "whoami", { account: "a" });
    await build.reached;
    state.commit = "before";
    await engine.switchOn(otherOwner);
    engine.use(first);
    const status = await waiting.status();
    await until(() => engine.registriesOf(id) === 0);
    delete state.commit;
    await engine.rebind(owner);
    const again = await engine.signedIn(id);
    const answer = await engine.called(again.access, "whoami", { account: "a" });
    build.open();
    expect({ status, builds, answer: outcomeOf(answer.body), held: engine.registriesOf(id) }).toEqual({ status: 503, builds: 2, answer: expect.objectContaining({ id: "a" }), held: 1 });
  });

  test("answers 401 to a request that passed the check of its bearer before the removal, and holds no registry", async () => {
    const check = gate();
    const wire = await signInAt({ verified: check.wait });
    const { id, access } = await wire.signedIn();
    const late = await raw(wire.standIn, "tools/call", { name: "quick", arguments: {} }, { path: "/mcp", token: access });
    await check.reached;
    await wire.run(wire.issuer.remove(registrationOf(id)));
    check.open();
    expect({ status: await late.status(), held: wire.route.registrations() }).toEqual({ status: 401, held: [] });
  });
});

describe("the times of the last use and the last answer", () => {
  test("are written beside the call: answers come while the issuer is busy", async () => {
    const engine = await servedAt();
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const busy = gate();
    const changing = Effect.runPromise(engine.store.regrant(registrationOf(id), (saved) => Effect.as(busy.wait, saved)));
    await busy.reached;
    const answers = [outcomeOf((await engine.called(access, "whoami", { account: "a" })).body), outcomeOf((await engine.called(access, "whoami", { account: "a" })).body)];
    const before = Effect.runSync(Effect.sync(() => engine.store.held(registrationOf(id))));
    busy.open();
    await changing;
    const noted = async () => registeredIn(await engine.action("client list", {}))[0];
    while ((await noted())?.answeredAt === undefined) await Bun.sleep(10);
    const first = await noted();
    await engine.time.later(5_000);
    await engine.called(access, "whoami", { account: "a" });
    const whoami = expect.objectContaining({ id: "a" });
    expect({ answers, before: before._tag === "Some" ? [before.value.usedAt, before.value.answeredAt] : undefined, used: first?.usedAt !== undefined, later: await noted() }).toEqual({ answers: [whoami, whoami], before: [undefined, undefined], used: true, later: first });
  });

  test("that cannot be saved change no answer of any registration", async () => {
    const { state, fixture } = breakable();
    const engine = await servedAt({ fixture });
    await engine.switchOn();
    const [A, B] = [await engine.signedIn(), await engine.signedIn()];
    state.commit = "before";
    const answers = [];
    for (const { access } of [A, B, A, B]) answers.push(outcomeOf((await engine.called(access, "whoami", { account: "a" })).body));
    const whoami = expect.objectContaining({ id: "a" });
    expect({ answers, noted: registeredIn(await engine.action("client list", {})).flatMap(({ usedAt, answeredAt }) => [usedAt, answeredAt]) }).toEqual({ answers: [whoami, whoami, whoami, whoami], noted: [undefined, undefined, undefined, undefined] });
  });
});
