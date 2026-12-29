import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { signIn, startSite } from "./harness.ts";
import { openEvents } from "./live-client.ts";
import type { AccountId, NewEvent, Place } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;
let cookies: Readonly<Record<"a" | "b", string>>;

beforeEach(async () => {
  fixture = await startSite();
  cookies = { a: (await signIn(fixture.site.transportOrigin, "a")).cookie, b: (await signIn(fixture.site.transportOrigin, "b")).cookie };
});

afterEach(async () => {
  await fixture.close();
});

const event = (number: number, given: NewEvent = {}) => ({ number, token: number, entity: `m-${number}`, revision: 1, body: `Event ${number}`, ...given });
const block = (number: number, given?: NewEvent) => `id: ${number}\nevent: change\ndata: ${JSON.stringify(event(number, given))}\n\n`;
const blocks = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => block(from + index)).join("");
const numbersIn = (text: string) =>
  text
    .split("\n\n")
    .slice(0, -1)
    .map((part) => Number(/^id: (\d+)$/mu.exec(part)?.[1]));

const append = async (count: number, account: AccountId = "a") => {
  for (let made = 0; made < count; made += 1) await fixture.run(fixture.site.live.append(account));
};
const open = (resume: { readonly header?: string; readonly after?: string } = {}, account: "a" | "b" = "a") =>
  openEvents(fixture.site.transportOrigin, `/api/events${resume.after === undefined ? "" : `?after=${resume.after}`}`, { cookie: cookies[account], ...(resume.header === undefined ? {} : { "last-event-id": resume.header }) });

describe("fixture site event stream", () => {
  test("cuts 20 connections at 20 places, and brings every event once and in order to a client that resumes", async () => {
    const accented = { body: "Costs 5 €" };
    const whole = (number: number) => block(number, number === 8 ? accented : undefined);
    const inside = Buffer.from(whole(8)).indexOf("€") + 1;
    const places: Place[] = [1, 2, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 26].map((number) => (number === 8 ? { event: 8, bytes: inside } : { event: number }));
    await append(7);
    await fixture.run(fixture.site.live.append("a", accented));
    await append(22);
    await fixture.run(fixture.site.live.drop("a", places));

    const resumes: number[] = [];
    const arrived: number[] = [];
    for (const { event: number, bytes } of places) {
      const last = arrived.at(-1) ?? 0;
      resumes.push(last);
      const { body, finished } = await (await open({ header: String(last) })).ended;
      const expected = Buffer.from(Array.from({ length: number - last }, (_, index) => whole(last + 1 + index)).join(""));
      const cut = bytes === undefined ? expected.length : expected.length - Buffer.byteLength(whole(number)) + bytes;
      expect({ number, body: body.toString("hex"), finished }).toEqual({ number, body: expected.subarray(0, cut).toString("hex"), finished: false });
      arrived.push(...numbersIn(body.toString("utf8")));
    }
    resumes.push(arrived.at(-1) ?? 0);
    const last = await open({ header: String(arrived.at(-1)) });
    await last.holds(block(30));
    arrived.push(...numbersIn(last.text()));
    last.close();

    expect(arrived).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    const seen = await fixture.run(fixture.site.live.connections);
    expect(seen.map(({ route, status, account, resume }) => ({ route, status, account, resume }))).toEqual(resumes.map((resume) => ({ route: "events", status: 200, account: "a", resume })));
    expect(seen).toHaveLength(21);
    expect(await fixture.run(fixture.site.requestsAt("transport", "events"))).toBe(21);
  });

  test("sends exactly the scripted bytes of the event that a drop lies in", async () => {
    const size = Buffer.byteLength(block(2));
    const cuts = [0, 1, 7, size - 1, size];
    await append(2);
    await fixture.run(fixture.site.live.drop("a", cuts.map((bytes) => ({ event: 2, bytes }))));

    for (const bytes of cuts) {
      const { body } = await (await open({ after: "0" })).ended;
      expect(body.toString("utf8")).toBe(block(1) + block(2).slice(0, bytes));
    }
    const sent = (await fixture.run(fixture.site.live.connections)).map((connection) => Buffer.concat(connection.sent).length - Buffer.byteLength(block(1)));
    expect(sent).toEqual(cuts);
  });

  test("ends a connection that it cuts behind 6 MB of unsent events, after every byte before the cut", async () => {
    const long = { body: "x".repeat(1_000_000) };
    for (let made = 0; made < 6; made += 1) await fixture.run(fixture.site.live.append("a", long));
    await fixture.run(fixture.site.live.drop("a", [{ event: 6, bytes: 500_000 }]));
    const client = await open({ after: "0" });
    const end = await Promise.race([client.ended, Bun.sleep(20_000)]);
    const expected = Buffer.from([1, 2, 3, 4, 5].map((number) => block(number, long)).join("") + block(6, long).slice(0, 500_000));
    expect(end === undefined ? "still open" : { finished: end.finished, bytes: end.body.length, same: end.body.equals(expected) }).toEqual({ finished: false, bytes: expected.length, same: true });
  });

  test("finishes its step before a test goes on that waited for a connection or an event", async () => {
    const { live } = fixture.site;
    const opened = fixture.run(Effect.andThen(live.until(([connection]) => connection?.account === "a"), live.append("a")));
    const first = await open();
    await opened;
    await append(1);
    await first.holds("id: 2\n");
    expect(numbersIn(first.text())).toEqual([1, 2]);

    const repeated = fixture.run(Effect.andThen(live.until((connections) => connections[1]?.sent.length === 1), live.append("a")));
    const second = await open({ after: "0" });
    await repeated;
    await second.holds("id: 3\n");
    expect(numbersIn(second.text())).toEqual([1, 2, 3]);

    const spread = fixture.run(Effect.andThen(live.until((connections) => connections[0]?.sent.length === 4), live.append("a")));
    await append(1);
    await spread;
    for (const client of [first, second]) {
      await client.holds("id: 5\n");
      expect(numbersIn(client.text())).toEqual([1, 2, 3, 4, 5]);
    }
  });

  test("cuts between two events of one token, and brings both after a resume from before them", async () => {
    await fixture.run(fixture.site.live.drop("a", [{ event: 2 }]));
    const first = await open();
    await append(1);
    await fixture.run(fixture.site.live.append("a", { token: 17 }));
    await fixture.run(fixture.site.live.append("a", { token: 17 }));
    await fixture.run(fixture.site.live.append("a", { token: 2 }));

    expect((await first.ended).body.toString("utf8")).toBe(block(1) + block(2, { token: 17 }));
    const second = await open({ after: "1" });
    await second.holds(block(4, { token: 2 }));
    expect(second.text()).toBe(block(2, { token: 17 }) + block(3, { token: 17 }) + block(4, { token: 2 }));
  });

  test("answers a resume from before the replay window with 410 and the first number left, or with the rest alone", async () => {
    await append(9);
    await fixture.run(fixture.site.live.keepLatest("a", 5, "answered"));
    const gone = await open({ after: "2" });
    const { body } = await gone.ended;
    expect({ status: gone.status, body: JSON.parse(body.toString("utf8")) as unknown }).toEqual({ status: 410, body: { error: "gone", first: 5 } });
    expect((await open({ after: "3" })).status).toBe(410);
    const edge = await open({ after: "4" });
    await edge.holds(block(9));
    expect(edge.text()).toBe(blocks(5, 9));

    await fixture.run(fixture.site.live.keepLatest("a", 5, "silent"));
    const silent = await open({ after: "2" });
    expect(silent.status).toBe(200);
    await silent.holds(block(9));
    expect(silent.text()).toBe(blocks(5, 9));
    expect((await fixture.run(fixture.site.live.connections)).map(({ status, resume }) => [status, resume])).toEqual([[410, 2], [410, 3], [200, 4], [200, 2]]);
  });

  test("leaves a number out on a connection that stays open", async () => {
    await append(3);
    const client = await open({ after: "3" });
    await append(1);
    await fixture.run(fixture.site.live.skipNumber("a"));
    await append(1);
    expect((await fixture.run(fixture.site.live.connections)).map((connection) => connection.open)).toEqual([true]);
    await client.holds("id: 6\n");
    expect(client.text()).toBe(block(4) + block(6));
  });

  test("sends two edits of one entity in the order of their arrival", async () => {
    const edit = (revision: number): NewEvent => ({ entity: "m-1", revision, body: `Revision ${revision}` });
    const expected = block(1, edit(3)) + block(2, edit(2));
    const live = await open();
    await fixture.run(fixture.site.live.append("a", edit(3)));
    await fixture.run(fixture.site.live.append("a", edit(2)));
    const repeated = await open({ after: "0" });
    for (const client of [live, repeated]) {
      await client.holds("Revision 2");
      expect(client.text()).toBe(expected);
    }
  });

  test("resumes by the header when the parameter names another number, and refuses a value that is no number", async () => {
    await append(4);
    const client = await open({ header: "3", after: "1" });
    await client.holds(block(4));
    expect(client.text()).toBe(block(4));
    expect((await open({ after: "later" })).status).toBe(400);
    expect((await fixture.run(fixture.site.live.connections)).map(({ status, resume }) => [status, resume])).toEqual([[200, 3], [400, undefined]]);
  });

  test("answers 401 without a session, and gives each account its own events", async () => {
    await append(1);
    await fixture.run(fixture.site.live.append("b", { body: "For Ben" }));
    expect((await openEvents(fixture.site.transportOrigin, "/api/events?after=0")).status).toBe(401);
    const client = await open({ after: "0" }, "b");
    await append(1);
    await fixture.run(fixture.site.live.append("b"));
    await client.holds("id: 2\n");
    expect(client.text()).toBe(block(1, { body: "For Ben" }) + block(2));
  });

  test("sends the bytes that the test gives as they are, before an event and after it", async () => {
    const prelude = Buffer.from("\uFEFF\uFEFFdata: first\rdata: kept\r\r: a comment\nretry: 1500\n\nid:\n\n");
    const tail = Buffer.from("id: 42\ndata: unfin");
    const client = await open();
    await fixture.run(fixture.site.live.sendRaw("a", prelude));
    await append(1);
    await fixture.run(fixture.site.live.sendRaw("a", tail));
    await client.holds("unfin");
    expect(Buffer.from(client.text()).toString("hex")).toBe(Buffer.concat([prelude, Buffer.from(block(1)), tail]).toString("hex"));
  });

  test("sends the next connection alone to the second origin, and follows it nowhere", async () => {
    await append(1);
    await fixture.run(fixture.site.live.redirectNext("a"));
    const moved = await open({ after: "0" });
    expect({ status: moved.status, location: moved.headers.get("location") }).toEqual({ status: 302, location: `${fixture.site.secondOrigin}/api/events` });
    const next = await open({ after: "0" });
    expect(next.status).toBe(200);
    await next.holds(block(1));
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);
  });

  test("serves a standard client with the headers of an event stream", async () => {
    await append(1);
    await fixture.run(fixture.site.live.drop("a", [{ event: 2 }]));
    const response = await fetch(`${fixture.site.transportOrigin}/api/events?after=0`, { headers: { cookie: cookies.a } });
    expect({ status: response.status, type: response.headers.get("content-type"), cache: response.headers.get("cache-control") }).toEqual({ status: 200, type: "text/event-stream", cache: "no-store" });
    const reader = response.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe(block(1));
    await reader?.cancel();
  });
});
