import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeToken, openConnection, signIn, startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;
let connections: Awaited<ReturnType<typeof openConnection>>[] = [];

beforeEach(async () => {
  fixture = await startSite();
  connections = [];
});

afterEach(async () => {
  for (const connection of connections) connection.close();
  await fixture.close();
});

const connection = async (localPort?: number) => {
  const opened = await openConnection(fixture.site.transportOrigin, localPort);
  connections.push(opened);
  return opened;
};

const authored = async (text: string) => {
  const ada = await signIn(fixture.site.transportOrigin, "a");
  const token = await composeToken(fixture.site.transportOrigin, ada.cookie, "c-1", "/transport/compose");
  return { headers: { ...ada.headers, "content-type": "application/json" }, body: JSON.stringify({ text, token }) };
};

const write = async (target: Awaited<ReturnType<typeof openConnection>>, text: string) => target.send("POST", "/transport/c-1", await authored(text));

const within = <A>(promise: Promise<A>) => Promise.race([promise, Bun.sleep(2000).then(() => "timed out" as const)]);

const texts = async () => (await fixture.run(fixture.site.messages("a", "c-1"))).map((message) => message.text);

describe("fixture site transport", () => {
  test("answers 421 to a write on a reused connection and applies the same request on a fresh one", async () => {
    const reused = await connection();
    const original = await authored("hello");
    await fixture.run(fixture.site.misdirect(1));

    expect((await reused.send("GET", "/transport")).status).toBe(200);
    expect((await reused.send("POST", "/transport/c-1", original)).status).toBe(421);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 0, misdirected: 1 });

    expect((await (await connection()).send("POST", "/transport/c-1", original)).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 2, effects: 1, misdirected: 1 });

    expect((await write(reused, "again")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 3, effects: 2, misdirected: 1 });
  });

  test("serves the first request of a fresh connection while a 421 is armed", async () => {
    await fixture.run(fixture.site.misdirect(1));

    expect((await write(await connection(), "hello")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, misdirected: 0 });
  });

  test("treats a new connection from an address and port seen before as fresh", async () => {
    const first = await connection();
    expect((await first.send("GET", "/transport")).status).toBe(200);
    await first.reset();
    await fixture.run(fixture.site.misdirect(1));

    const second = await connection(first.localPort);

    expect(second.localPort).toBe(first.localPort);
    expect((await write(second, "hello")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, misdirected: 0 });
  });

  test("answers the session and the receipt of an accepted write on the transport origin to the writing account alone", async () => {
    const ada = await signIn(fixture.site.transportOrigin, "a");
    const ben = await signIn(fixture.site.origin, "b");
    await fixture.run(fixture.site.reply("transport", ["accepted"]));
    const token = await composeToken(fixture.site.transportOrigin, ada.cookie, "c-1", "/transport/compose");

    const accepted = await (await connection()).send("POST", "/transport/c-1", { headers: { ...ada.headers, "content-type": "application/json" }, body: JSON.stringify({ text: "later", token }) });
    const location = "headers" in accepted ? (accepted.headers.get("location") ?? "") : "";

    expect(accepted.status).toBe(202);
    expect(new URL(location).origin).toBe(fixture.site.transportOrigin);
    const own = await fetch(location, { headers: { cookie: ada.cookie } });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ account: "a", conversationId: "c-1", messageId: "c-1-m4", token });
    expect((await fetch(location)).status).toBe(401);
    expect((await fetch(location, { headers: { cookie: ben.cookie } })).status).toBe(404);
    expect(await (await fetch(`${fixture.site.transportOrigin}/session`, { headers: { cookie: ada.cookie } })).json()).toMatchObject({ account: { id: "a" } });
    expect((await fetch(`${fixture.site.transportOrigin}/session`)).status).toBe(401);
  });

  test("drops the reply after it applies the write", async () => {
    await fixture.run(fixture.site.dropReply);

    expect(await write(await connection(), "dropped")).toEqual({ status: "closed", received: 0 });
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, misdirected: 0 });
    expect(await texts()).toContain("dropped");
  });

  test("ends a write held before its effect when the fixture closes and applies nothing", async () => {
    const hold = await fixture.run(fixture.site.hold("transport", "before"));
    const pending = write(await connection(), "held");
    await fixture.run(hold.reached);

    expect(await within(fixture.close())).toBeUndefined();
    expect(await within(pending)).toEqual({ status: "closed", received: 0 });
    await fixture.run(hold.release);
    await Bun.sleep(100);

    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3"]);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 0, misdirected: 0 });
  });

  test("ends a write held after its effect when the fixture closes and keeps the single effect", async () => {
    const hold = await fixture.run(fixture.site.hold("transport", "after"));
    const pending = write(await connection(), "held");
    await fixture.run(hold.reached);

    expect(await within(fixture.close())).toBeUndefined();
    expect(await within(pending)).toEqual({ status: "closed", received: 0 });
    await fixture.run(hold.release);
    await Bun.sleep(100);

    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3", "held"]);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, misdirected: 0 });
  });
});
