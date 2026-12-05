import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openConnection, signIn, startSite } from "./harness.ts";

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

const connection = async () => {
  const opened = await openConnection(fixture.site.origin);
  connections.push(opened);
  return opened;
};

const write = async (target: Awaited<ReturnType<typeof openConnection>>, key: string, text: string) => {
  const ada = await signIn(fixture.site.origin, "a");
  return target.send("POST", "/transport/a-1", { headers: { ...ada.headers, "idempotency-key": key, "content-type": "application/json" }, body: JSON.stringify({ text }) });
};

describe("fixture site transport", () => {
  test("answers 421 to a write on a reused connection and applies the retry on a fresh one", async () => {
    const reused = await connection();
    await fixture.run(fixture.site.misdirect(1));

    expect((await reused.send("GET", "/transport")).status).toBe(200);
    expect((await write(reused, "k-1", "hello")).status).toBe(421);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 0, handoffs: 1, misdirected: 1 });

    expect((await write(await connection(), "k-1", "hello")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 2, effects: 1, handoffs: 1, misdirected: 1 });

    expect((await write(reused, "k-2", "again")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 3, effects: 2, handoffs: 2, misdirected: 1 });
  });

  test("serves the first request of a fresh connection while a 421 is armed", async () => {
    await fixture.run(fixture.site.misdirect(1));

    expect((await write(await connection(), "k-1", "hello")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, handoffs: 1, misdirected: 0 });
  });

  test("drops the reply after it applies the write", async () => {
    await fixture.run(fixture.site.dropReply);

    expect(await write(await connection(), "k-1", "dropped")).toEqual({ status: "closed", received: 0 });
    expect(await fixture.run(fixture.site.count("transport"))).toEqual({ requests: 1, effects: 1, handoffs: 1, misdirected: 0 });
    expect((await fixture.run(fixture.site.messages("a-1"))).map((message) => message.text)).toContain("dropped");
  });
});
