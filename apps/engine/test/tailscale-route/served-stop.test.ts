import { afterEach, describe, expect, test } from "bun:test";
import { unavailable } from "@ownmcp.dev/mirror/credential";
import { Effect, Option } from "effect";
import { scratch } from "../harness.ts";
import { fileCredentials } from "../mirror-start.ts";
import { seedAccounts } from "../platform-engine.ts";
import { gate } from "../registered-accounts.ts";
import { closeRoutes, dialled, host } from "./harness.ts";
import { moving } from "./issuer.ts";
import { answerTo, conversation, heldSite, read, registrationOf, running, type Served, servedAt, silentClient } from "./served.ts";
import { resource } from "./sign-in.ts";

afterEach(closeRoutes);

describe("the stop of the engine", () => {
  const longest = 10_000;

  const stopTimed = async (engine: Served) => {
    const from = performance.now();
    await engine.stop();
    return performance.now() - from;
  };

  test("ends the listens at once, gives a read its two seconds, and answers the calls that never end, also with a client that reads nothing", async () => {
    const [never, soon] = [heldSite(), heldSite("session")];
    const silent = silentClient();
    const engine = await servedAt({ toolbox: silent.toolbox, executor: (site) => soon.executor(never.executor(site)) });
    await engine.switchOn();
    const { access } = await engine.signedIn();
    const listens = [await engine.listening(access), await engine.listening(access)];
    await silent.connect(engine, access);
    const ending = await engine.calling(access, "whoami", { account: "a" });
    const { reading, writing } = await running(engine, access);
    await never.reach(1, 1);
    await soon.reach(1, 0);
    const early = Promise.all(listens.map(({ ended }) => ended())).then(() => [ending, reading, writing].map(({ state }) => state.text.includes('"id":1')));
    const stopping = stopTimed(engine);
    await Bun.sleep(2_000);
    soon.read.open();
    const answers = [await answerTo(ending), await answerTo(reading), await answerTo(writing)];
    const took = await stopping;
    never.read.open();
    never.write.open();
    expect({ early: await early, answers, inTime: took < longest, waited: took > 4_500 }).toEqual({ early: [false, false, false], answers: [expect.objectContaining({ id: "a" }), "EngineStopped", "OutcomeUnknown"], inTime: true, waited: true });
  });

  test("answers 503 on every path of the route meanwhile, also to a request that still sends its body, and spends no refresh token", async () => {
    const root = scratch("served-stop");
    await seedAccounts(root);
    const site = heldSite();
    const engine = await servedAt({ root, executor: site.executor, time: moving(2_000) });
    await engine.switchOn();
    const { id, access, refresh } = await engine.signedIn();
    const late = await engine.calling(access, "whoami", { account: "a" }, 1);
    const reading = await engine.calling(access, "get_conversation", conversation);
    const listening = await engine.listening(access);
    await site.reach(1, 0);
    const stopping = engine.stop();
    await listening.ended();
    const during = [
      await late.status(),
      (await engine.refresh(id, refresh)).status,
      (await engine.registering()).status,
      (await engine.authorizing(id)).status,
      (await engine.revoke(id, refresh)).status,
      (await engine.answered("/.well-known/oauth-protected-resource/mcp")).status,
      (await engine.answered("/.well-known/oauth-authorization-server")).status,
      (await engine.called(access, "whoami", { account: "a" })).status,
    ];
    site.read.open();
    const answer = await answerTo(reading);
    await stopping;
    const next = await servedAt({ root, time: engine.time });
    await next.switchOn();
    expect({ during, answer, refreshed: (await next.refresh(id, refresh)).status }).toEqual({ during: Array(8).fill(503), answer: read, refreshed: 200 });
  });

  test("serves no route that opens meanwhile, whether its opening began before or after the stop", async () => {
    const site = heldSite();
    const engine = await servedAt({ executor: site.executor, time: moving(2_000) });
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const reading = await engine.calling(access, "get_conversation", conversation);
    const listening = await engine.listening(access);
    await site.reach(1, 0);
    const busy = gate();
    const changing = Effect.runPromise(engine.store.regrant(registrationOf(id), (saved) => Effect.as(busy.wait, saved)));
    await busy.reached;
    const before = engine.switchOn();
    const stopping = engine.stop();
    await listening.ended();
    busy.open();
    await changing;
    engine.use(await before);
    const status = (await engine.called(access, "whoami", { account: "a" })).status;
    const after = await Promise.race([engine.switchOn().then(() => "open"), Bun.sleep(1_000).then(() => "closed")]);
    site.read.open();
    expect({ status, after, answer: await answerTo(reading) }).toEqual({ status: 503, after: "closed", answer: read });
    await stopping;
  });

  test("lets a request for a token that has begun end and send its answer", async () => {
    const engine = await servedAt({ time: moving(2_000) });
    await engine.switchOn();
    const { id, refresh } = await engine.signedIn();
    const body = new URLSearchParams({ grant_type: "refresh_token", client_id: id, refresh_token: refresh, resource }).toString();
    const client = await dialled(engine.route());
    client.socket.write(`POST /oauth/token HTTP/1.1\r\nhost: ${host}\r\ncontent-type: application/x-www-form-urlencoded\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, -1)}`);
    const { quiet } = engine.route().listener;
    while (Option.isSome(await Effect.runPromise(Effect.timeoutOption(quiet, "1 millis")))) await Bun.sleep(2);
    const stopping = engine.stop();
    await Bun.sleep(1_500);
    client.socket.write(body.slice(-1));
    await client.until(({ text }) => text.includes("access_token"));
    expect(await client.status()).toBe(200);
    await stopping;
  });

  test("ends while a request looks at a keyring that never answers", async () => {
    const root = scratch("served-keyring");
    await seedAccounts(root);
    const first = await servedAt({ root });
    await first.switchOn();
    const { access } = await first.signedIn();
    await first.stop();
    const look = gate();
    let isHeld = false;
    const credentials = fileCredentials(root);
    const lookup: typeof credentials.lookup = (ref) => (ref.purpose === "issuer" ? Effect.as(isHeld ? look.wait : Effect.void, unavailable("ItemLocked")) : credentials.lookup(ref));
    const engine = await servedAt({ root, time: first.time, fixture: { credentials: { ...credentials, lookup } } });
    await engine.switchOn();
    isHeld = true;
    const asking = await engine.calling(access, "whoami", { account: "a" });
    await look.reached;
    const took = await stopTimed(engine);
    look.open();
    expect({ inTime: took < longest, answered: asking.state.text.includes('"id":1') }).toEqual({ inTime: true, answered: false });
  });

  test("during the grace of a removed registration leaves its calls their own refusals", async () => {
    const site = heldSite();
    const engine = await servedAt({ executor: site.executor });
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const { listening, reading, writing } = await running(engine, access);
    await site.reach(1, 1);
    await engine.action("client remove", { registration: id });
    await listening.ended();
    const stopping = stopTimed(engine);
    const answers = [await answerTo(reading), await answerTo(writing)];
    site.write.open();
    expect({ answers, inTime: (await stopping) < longest }).toEqual({ answers: ["GrantDenied", "OutcomeUnknown"], inTime: true });
  });
});
