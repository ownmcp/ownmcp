import { afterEach, expect, test } from "bun:test";
import { composeToken, openConnection, signIn, startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

afterEach(async () => {
  await fixture.close();
});

const logged = async () => fixture.run(fixture.site.requests);

const lines = async () => (await logged()).map(({ at, method, path, query, status, session }) => [at, method, `${path}${query}`, status, session]);

test.each([["open", {}], ["strict", { strict: true }]] as const)("the log of the %s site names every request at each origin, with its answer and the number of its session", async (_, options) => {
  fixture = await startSite(options);
  const { origin, secondOrigin, transportOrigin } = fixture.site;
  const before = Date.now();
  await fetch(`${origin}/home`, { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  const ada = await signIn(origin, "a");
  const ben = await signIn(transportOrigin, "b");
  await fetch(`${origin}/api/conversations?limit=1`, { headers: ada.headers });
  await fetch(`${transportOrigin}/transport/nowhere`, { headers: ben.headers });
  await fetch(`${secondOrigin}/landing?from=home`, { headers: { cookie: ada.cookie } });
  await fetch(`${origin}/nowhere`);
  await fetch(`${origin}/home`, { method: "DELETE" });
  await fetch(`${origin}/session`, { method: "DELETE", headers: ada.headers });
  await fetch(`${origin}/session`, { headers: ada.headers });

  expect(await lines()).toEqual([
    ["origin", "GET", "/home", 200, undefined],
    ["origin", "POST", "/session", 200, undefined],
    ["transport", "POST", "/session", 200, undefined],
    ["origin", "GET", "/api/conversations?limit=1", 200, 1],
    ["transport", "GET", "/transport/nowhere", 404, 2],
    ["second", "GET", "/landing?from=home", 200, 1],
    ["origin", "GET", "/nowhere", 404, undefined],
    ["origin", "DELETE", "/home", 404, undefined],
    ["origin", "DELETE", "/session", 204, 1],
    ["origin", "GET", "/session", 401, undefined],
  ]);
  const all = await logged();
  expect(all[0]).toMatchObject({ kind: "document", mode: "navigate" });
  const times = [before, ...all.map(({ time }) => time), Date.now()];
  expect(times).toEqual(times.toSorted((one, other) => one - other));
  for (const secret of [...ada.cookie.split("; "), ...ben.cookie.split("; ")]) expect(JSON.stringify(all)).not.toContain(secret.split("=")[1] ?? "");
});

test("a request stands in the log without a status until its answer leaves, and for good when it never does", async () => {
  fixture = await startSite();
  const { site, run } = fixture;
  const { headers, cookie } = await signIn(site.origin, "a");
  const hold = await run(site.stall("answer"));
  const held = fetch(`${site.origin}/reading/people/tamsin-vale?holds=answer`);
  await run(hold.reached);
  const during = (await lines()).at(-1);
  await run(hold.release);
  await held;
  const token = await composeToken(site.origin, cookie, "c-1");
  await run(site.dropReply);
  const lost = await fetch(`${site.transportOrigin}/transport/c-1`, { method: "POST", headers, body: JSON.stringify({ text: "Hello", token }) }).then(() => "answered", () => "lost");
  const [one, other] = [await openConnection(site.origin), await openConnection(site.origin)];
  void one.send("GET", "/stalled/one");
  await run((await run(site.stall("one"))).reached);
  void other.send("GET", "/stalled/two?begun");
  await run((await run(site.stall("two"))).reached);
  await run(site.stop);
  await Promise.all([one.ended, other.ended]);
  await run(site.start);

  expect([during, lost]).toEqual([["origin", "GET", "/reading/people/tamsin-vale?holds=answer", undefined, undefined], "lost"]);
  expect((await lines()).slice(1).map(([, , address, status]) => [address, status])).toEqual([
    ["/reading/people/tamsin-vale?holds=answer", 200],
    ["/api/compose?conversation=c-1", 200],
    ["/transport/c-1", undefined],
    ["/stalled/one", undefined],
    ["/stalled/two?begun", 200],
  ]);
});

test("a live stream and a socket stand in the log once they open, and a refused socket with its refusal", async () => {
  fixture = await startSite();
  const { transportOrigin } = fixture.site;
  const { cookie } = await signIn(transportOrigin, "a");
  const stream = await fetch(`${transportOrigin}/api/events`, { headers: { cookie } });
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==" };
  const [one, other] = [await openConnection(transportOrigin), await openConnection(transportOrigin)];
  await one.send("GET", "/api/socket", { headers: { ...upgrade, cookie } });
  await other.send("GET", "/api/socket", { headers: upgrade });
  one.close();
  other.close();
  await stream.body?.cancel();

  expect((await lines()).slice(1)).toEqual([
    ["transport", "GET", "/api/events", 200, 1],
    ["transport", "GET", "/api/socket", 101, 1],
    ["transport", "GET", "/api/socket", 401, undefined],
  ]);
});
