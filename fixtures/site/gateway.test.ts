import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { startSite } from "./harness.ts";
import { openFrames } from "./live-client.ts";
import { botTokens } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

type Payload = { readonly op: number; readonly d: unknown; readonly s: number | null; readonly t: string | null };
type Ready = { readonly session_id: string; readonly resume_gateway_url: string };

const append = async (count: number) => {
  for (let made = 0; made < count; made += 1) await fixture.run(fixture.site.live.append("a"));
};

const open = async () => {
  const client = await openFrames(fixture.site.transportOrigin, "/gateway?v=10&encoding=json");
  const payloads = async (count: number) => (await client.count(count)).map(({ payload }) => JSON.parse(payload.toString("utf8")) as Payload);
  const say = (op: number, d: unknown) => client.send(1, JSON.stringify({ op, d }));
  await payloads(1);
  return { ...client, payloads, say };
};
type Client = Awaited<ReturnType<typeof open>>;

const identify = { token: botTokens.a, intents: 513, properties: { os: "linux", browser: "test", device: "test" } };
const identified = async () => {
  const client = await open();
  client.say(2, identify);
  const ready = (await client.payloads(2))[1]?.d as Ready;
  return { client, ready };
};
const resume = async (session: string, seq: number, token = botTokens.a) => {
  const client = await open();
  client.say(6, { token, session_id: session, seq });
  return client;
};
const answered = async (client: Client, after: number) => {
  const answer = (await client.count(after + 1))[after];
  return answer?.opcode === 8 ? answer.payload.readUInt16BE(0) : answer?.payload.toString("utf8");
};
const outline = (payloads: readonly Payload[]) => payloads.map(({ op, s, t }) => ({ op, s, t }));
const dispatched = (s: number, t = "FEED_EVENT") => ({ op: 0, s, t });
const plain = (op: number) => ({ op, s: null, t: null });

describe("fixture site gateway", () => {
  test("numbers the dispatches of a session, and repeats the missed ones alone before it reports the resume", async () => {
    await fixture.run(fixture.site.live.announceInterval(1234));
    await fixture.run(fixture.site.live.drop("a", [{ event: 2 }]));
    const { client, ready } = await identified();
    expect((await client.payloads(2))[0]).toEqual({ op: 10, d: { heartbeat_interval: 1234 }, s: null, t: null });
    expect(ready).toMatchObject({ v: 10, session_id: "session-1", resume_gateway_url: `${fixture.site.transportOrigin.replace("http", "ws")}/gateway` });
    await append(4);
    const before = (await client.ended).map(({ opcode, payload }) => ({ opcode, ...(JSON.parse(payload.toString("utf8")) as Payload) }));
    expect(before.map(({ opcode, op, s, t }) => ({ opcode, op, s, t }))).toEqual([plain(10), dispatched(1, "READY"), dispatched(2), dispatched(3)].map((sent) => ({ opcode: 1, ...sent })));

    const again = await resume(ready.session_id, 3);
    const after = await again.payloads(4);
    expect(outline(after)).toEqual([plain(10), dispatched(4), dispatched(5), dispatched(5, "RESUMED")]);
    expect(after.slice(1, 3).map(({ d }) => d)).toEqual([3, 4].map((number) => ({ number, token: number, entity: `m-${number}`, revision: 1, body: `Event ${number}` })));
    await append(1);
    expect(outline(await again.payloads(5)).at(-1)).toEqual(dispatched(6));
    expect((await fixture.run(fixture.site.live.connections)).map(({ route, account, resume: from }) => ({ route, account, from }))).toEqual([{ route: "gateway", account: "a", from: undefined }, { route: "gateway", account: "a", from: 3 }]);
  });

  test("cuts inside a dispatch after the scripted bytes", async () => {
    await fixture.run(fixture.site.live.drop("a", [{ event: 1, bytes: 9 }]));
    const { client, ready } = await identified();
    await append(1);
    const last = (await client.ended).at(-1);
    expect({ whole: last?.whole, text: last?.payload.toString("utf8") }).toEqual({ whole: false, text: '{"op":0,"' });
    expect(outline(await (await resume(ready.session_id, 1)).payloads(3))).toEqual([plain(10), dispatched(2), dispatched(2, "RESUMED")]);
  });

  test("leaves a number out of the sequence for a scripted loss alone", async () => {
    const { live } = fixture.site;
    await fixture.run(live.skipNumber("a"));
    const { client, ready } = await identified();
    await append(1);
    await fixture.run(live.skipNumber("a"));
    await append(1);
    expect(outline(await client.payloads(4))).toEqual([plain(10), dispatched(1, "READY"), dispatched(2), dispatched(4)]);

    client.close();
    await fixture.run(live.until(([connection]) => connection?.open === false));
    await fixture.run(live.skipNumber("a"));
    await fixture.run(live.drop("a", [{ event: 4 }]));
    const cut = await resume(ready.session_id, 1);
    expect(outline((await cut.ended).map(({ payload }) => JSON.parse(payload.toString("utf8")) as Payload))).toEqual([plain(10), dispatched(2), dispatched(4)]);
    const last = await resume(ready.session_id, 4);
    await last.payloads(2);
    await append(1);
    expect(outline(await last.payloads(3))).toEqual([plain(10), dispatched(4, "RESUMED"), dispatched(6)]);
  });

  test("finishes a resume before a test goes on that waited for one of its events", async () => {
    const { live } = fixture.site;
    const { client, ready } = await identified();
    await append(2);
    client.close();
    const reaction = fixture.run(Effect.andThen(live.until((connections) => connections[1]?.sent.length === 2), live.append("a")));
    const again = await resume(ready.session_id, 1);
    await reaction;
    expect(outline(await again.payloads(5))).toEqual([plain(10), dispatched(2), dispatched(3), dispatched(3, "RESUMED"), dispatched(4)]);
  });

  test("cuts the earlier connection of a session that a client resumes on a new one", async () => {
    const { client, ready } = await identified();
    await (await resume(ready.session_id, 1)).payloads(2);
    expect((await fixture.run(fixture.site.live.connections)).map((connection) => connection.open)).toEqual([false, true]);
    expect((await client.ended).map(({ opcode }) => opcode)).toEqual([1, 1]);
  });

  test("leaves out the scripted number of acknowledgements alone", async () => {
    const { client } = await identified();
    client.say(1, 1);
    await client.payloads(3);
    await fixture.run(fixture.site.live.withholdAcknowledgements("a", 1));
    client.say(1, 1);
    await fixture.run(fixture.site.live.until(([connection]) => connection?.received.length === 3));
    await append(1);
    client.say(1, 2);
    await fixture.run(fixture.site.live.until(([connection]) => connection?.received.length === 4));
    await append(1);
    expect(outline((await client.payloads(5)).slice(0, 5))).toEqual([plain(10), dispatched(1, "READY"), plain(11), dispatched(2), plain(11)]);
  });

  test("asks for a heartbeat and for a new connection when the test says so", async () => {
    const { client } = await identified();
    await fixture.run(fixture.site.live.heartbeat("a"));
    await fixture.run(fixture.site.live.askToReconnect("a"));
    expect((await client.payloads(4)).slice(2)).toEqual([{ op: 1, d: null, s: null, t: null }, { op: 7, d: null, s: null, t: null }]);
  });

  test("ends a session that a client may resume, and one that it may not", async () => {
    const { client, ready } = await identified();
    await fixture.run(fixture.site.live.endSession("a", true));
    await append(1);
    expect((await client.payloads(3))[2]).toMatchObject({ op: 9, d: true });
    client.say(6, { token: botTokens.a, session_id: ready.session_id, seq: 1 });
    expect(outline(await client.payloads(5)).slice(3)).toEqual([dispatched(2), dispatched(2, "RESUMED")]);

    await fixture.run(fixture.site.live.endSession("a", false));
    expect((await client.payloads(6))[5]).toMatchObject({ op: 9, d: false });
    expect((await (await resume(ready.session_id, 2)).payloads(2))[1]).toMatchObject({ op: 9, d: false });
    client.say(2, identify);
    expect((await client.payloads(7))[6]).toMatchObject({ op: 0, s: 1, t: "READY", d: { session_id: "session-2" } });
  });

  test("names the scripted resume address, also one that no server serves", async () => {
    await fixture.run(fixture.site.live.nameResumeAddress("a", "wss://gateway.invalid"));
    expect((await identified()).ready.resume_gateway_url).toBe("wss://gateway.invalid");
  });

  test("refuses a resume from before the replay window, or repeats the rest without a hint", async () => {
    const first = await identified();
    const second = await identified();
    await append(4);
    await fixture.run(fixture.site.live.keepLatest("a", 2, "silent"));
    expect(outline(await (await resume(first.ready.session_id, 1)).payloads(4)).slice(1)).toEqual([dispatched(4), dispatched(5), dispatched(5, "RESUMED")]);
    await fixture.run(fixture.site.live.keepLatest("a", 2, "answered"));
    expect((await (await resume(second.ready.session_id, 2)).payloads(2))[1]).toMatchObject({ op: 9, d: false });
  });

  test("keeps a session after any end but a close with 1000 or 1001 by the client", async () => {
    const outcomes: unknown[] = [];
    for (const code of [1000, 1001, 4000]) {
      const { client, ready } = await identified();
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code);
      client.send(8, payload);
      await client.ended;
      outcomes.push((await (await resume(ready.session_id, 1)).payloads(2))[1]?.op);
    }
    expect(outcomes).toEqual([9, 9, 0]);
  });

  test("closes with the documented code on each wrong frame of a client", async () => {
    const wrongToken = { ...identify, token: "invented-bot-z" };
    const fresh: ReadonlyArray<readonly [number, (client: Client) => void]> = [
      [4001, (client) => client.say(99, null)],
      [4001, (client) => client.say(2, { token: botTokens.a })],
      [4002, (client) => client.send(1, "{")],
      [4003, (client) => client.say(3, {})],
      [4004, (client) => client.say(2, wrongToken)],
      [4004, (client) => client.say(6, { token: "invented-bot-z", session_id: "session-1", seq: 1 })],
    ];
    for (const [code, act] of fresh) {
      const client = await open();
      act(client);
      expect(await answered(client, 1)).toBe(code);
    }
    const { client, ready } = await identified();
    client.say(2, identify);
    expect(await answered(client, 2)).toBe(4005);
    expect(await answered(await resume(ready.session_id, 2), 1)).toBe(4007);
  });
});
