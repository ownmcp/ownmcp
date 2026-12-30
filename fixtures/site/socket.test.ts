import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";
import { type ClientFrame, openEvents, openFrames } from "./live-client.ts";
import type { NewEvent, Place } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;
let cookie: string;

beforeEach(async () => {
  fixture = await startSite();
  ({ cookie } = await signIn(fixture.site.transportOrigin, "a"));
});

afterEach(async () => {
  await fixture.close();
});

const message = (number: number, given: NewEvent = {}) => JSON.stringify({ number, token: number, entity: `m-${number}`, revision: 1, body: `Event ${number}`, ...given });
const textFrame = (number: number) => ({ whole: true, opcode: 1, text: message(number) });
const shown = (frames: readonly ClientFrame[]) => frames.map(({ whole, opcode, payload }) => ({ whole, opcode, text: payload.toString("utf8") }));

const append = async (count: number) => {
  for (let made = 0; made < count; made += 1) await fixture.run(fixture.site.live.append("a"));
};
const open = (after?: number | string, headers: Readonly<Record<string, string>> = { cookie }) => openFrames(fixture.site.transportOrigin, `/api/socket${after === undefined ? "" : `?after=${after}`}`, headers);

const standard = (after: number) => {
  const socket = new WebSocket(`${fixture.site.transportOrigin.replace("http", "ws")}/api/socket?after=${after}`, { headers: { cookie } });
  const messages: string[] = [];
  let arrived = () => {};
  socket.onmessage = ({ data }) => {
    messages.push(String(data));
    arrived();
  };
  const ended = new Promise<{ readonly code: number; readonly wasClean: boolean }>((resolve) => {
    socket.onclose = ({ code, wasClean }) => resolve({ code, wasClean });
  });
  const received = (count: number) =>
    new Promise<readonly string[]>((resolve) => {
      arrived = () => {
        if (messages.length >= count) resolve(messages);
      };
      arrived();
    });
  return { socket, messages, ended, received };
};

describe("fixture site socket", () => {
  test("cuts 20 connections at 20 places without a close frame, and brings every event once and in order to a client that resumes", async () => {
    const inside = 30;
    const places: Place[] = [1, 2, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 26].map((number) => (number === 8 ? { event: 8, bytes: inside } : { event: number }));
    await append(30);
    await fixture.run(fixture.site.live.drop("a", places));

    const resumes: number[] = [];
    let last = 0;
    for (const { event, bytes } of places) {
      resumes.push(last);
      const frames = shown(await (await open(last)).ended);
      const whole = Array.from({ length: event - last }, (_, index) => textFrame(last + 1 + index));
      expect(frames).toEqual(bytes === undefined ? whole : [...whole.slice(0, -1), { whole: false, opcode: 1, text: message(event).slice(0, bytes) }]);
      last = bytes === undefined ? event : event - 1;
    }
    resumes.push(last);
    const rest = await open(last);
    expect(shown(await rest.count(4))).toEqual([27, 28, 29, 30].map(textFrame));

    const seen = await fixture.run(fixture.site.live.connections);
    expect(seen.map(({ route, status, resume }) => ({ route, status, resume }))).toEqual(resumes.map((resume) => ({ route: "socket", status: 101, resume })));
    expect(seen).toHaveLength(21);
  });

  test("shows a standard client each event, and an unclean end without a code at a drop", async () => {
    const long = { body: "x".repeat(70_000) };
    await append(1);
    await fixture.run(fixture.site.live.append("a", long));
    await fixture.run(fixture.site.live.drop("a", [{ event: 3 }]));
    const client = standard(0);
    expect(await client.received(2)).toEqual([message(1), message(2, long)]);
    await append(1);
    expect(await client.ended).toEqual({ code: 1006, wasClean: false });
    expect(client.messages.at(-1)).toBe(message(3));
  });

  test("ends a connection that it cuts behind 6 MB of unsent events, after every message before the cut", async () => {
    const long = { body: "x".repeat(1_000_000) };
    for (let made = 0; made < 6; made += 1) await fixture.run(fixture.site.live.append("a", long));
    await fixture.run(fixture.site.live.drop("a", [{ event: 6 }]));
    const client = standard(0);
    const end = await Promise.race([client.ended, Bun.sleep(20_000)]);
    expect({ code: end?.code, whole: client.messages.map((text, index) => text === message(index + 1, long)) }).toEqual({ code: 1006, whole: [true, true, true, true, true, true] });
  });

  test("answers a ping and a close of the client, and joins the fragments of its message", async () => {
    const client = await open();
    client.send(1, "one ", false);
    client.send(9, "still there");
    client.send(0, "message");
    client.send(8, Buffer.from([0x0f, 0xa0]));
    expect((await client.ended).map(({ opcode, payload }) => [opcode, payload.toString("latin1")])).toEqual([[10, "still there"], [8, "\u000f\u00a0"]]);
    const [seen] = await fixture.run(fixture.site.live.until(([connection]) => connection?.open === false));
    expect({ received: seen?.received, closeCode: seen?.closeCode }).toEqual({ received: ["one message"], closeCode: 4000 });
  });

  test("refuses a handshake as the event stream refuses a request", async () => {
    await append(9);
    await fixture.run(fixture.site.live.keepLatest("a", 5, "answered"));
    const signedOut = await open(0, {});
    const gone = await open(2);
    await fixture.run(fixture.site.live.redirectNext("a"));
    const moved = await open(4);
    const invalid = await open("later");
    expect([signedOut.status, gone.status, moved.status, invalid.status]).toEqual([401, 410, 302, 400]);
    await gone.ended;
    expect(JSON.parse(gone.body())).toEqual({ error: "gone", first: 5 });
    expect(moved.headers.get("location")).toBe(`${fixture.site.secondOrigin}/api/socket`);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);
  });

  test("asks a request without a handshake for one, and answers an unknown address as before", async () => {
    const { transportOrigin } = fixture.site;
    const plain = await openEvents(transportOrigin, "/api/socket", { cookie });
    const unknown = await openEvents(transportOrigin, "/api/unknown");
    const upgraded = await openFrames(transportOrigin, "/api/unknown");
    await upgraded.ended;
    expect([plain.status, unknown.status, upgraded.status]).toEqual([426, 404, 404]);
    expect(JSON.parse(upgraded.body())).toEqual({ error: "not-found" });
    expect((await openFrames(transportOrigin, "/api/socket", { cookie, "sec-websocket-version": "8" })).status).toBe(400);
  });
});
