import { afterEach, describe, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";
import type { Added } from "./site.ts";

const desk = { "x-desk": "K7Q2M9XA" };

const query = "9c41f07be2d85a36c0f1b7e4d2a95836ef07c4b1a8d23e6579b0c8f4e1d6a372";

let fixture: Awaited<ReturnType<typeof startSite>>;

afterEach(async () => {
  await fixture.close();
});

const add = (...added: readonly Added[]) => Promise.all(added.map((one) => fixture.run(fixture.site.add(one))));

describe.each([["open", {}], ["strict", { strict: true }]] as const)("an entry added to the running %s site", (_, options) => {
  const started = async () => {
    fixture = await startSite(options);
    const { origin, transportOrigin } = fixture.site;
    const { headers } = await signIn(origin, "a");
    const { headers: ben } = await signIn(origin, "b");
    const answer = async (path: string, as = headers) => {
      const response = await fetch(`${origin}${path}`, { headers: as });
      return { status: response.status, body: response.ok ? ((await response.json()) as unknown) : undefined };
    };
    const card = async (path: string) => (await fetch(`${origin}/reading/cards/${path}?card=0`)).text();
    return { origin, transportOrigin, headers, ben, answer, card };
  };

  test("is a crossing on its day, from its harbour", async () => {
    const { answer, origin } = await started();
    const crossing = { from: "Port Hollin", to: "Tarn Point", day: "4 November", departs: "22:05", arrives: "23:45", ship: "Sanderling" };
    const at = async (from: string, day: string) => (await answer(`/api/crossings?${new URLSearchParams({ query, from, day })}`)).body as { readonly crossings: readonly unknown[] };
    const before = await at("Port Hollin", "4 November");
    await add({ kind: "crossing", ...crossing });
    expect(await at("Port Hollin", "4 November")).toEqual({ crossings: [...before.crossings, crossing] });
    for (const [from, day] of [["Port Hollin", "5 November"], ["Skerry Bay", "4 November"]] as const) expect((await at(from, day)).crossings).not.toContainEqual(crossing);
    expect((await fetch(`${origin}/api/crossings`, { headers: { "x-site-version": "2.0.0" } })).status).toBe(401);
  });

  test("is a conversation of one account, in the list, the search and the messages", async () => {
    const { answer, ben, headers, origin } = await started();
    const messages = [
      { direction: "in", text: "Is the slipway free on Monday?", sentAt: "2026-11-02T09:00:00.000Z" },
      { direction: "out", text: "Yes, from seven.", sentAt: "2026-11-02T09:05:00.000Z" },
    ] as const;
    await add({ kind: "conversation", account: "a", peer: "Tove Marrick", messages });
    const { items } = (await answer("/api/conversations?limit=50")).body as { readonly items: ReadonlyArray<{ readonly id: string; readonly title: string }> };
    const id = items.at(-1)?.id ?? "";
    expect(items.map(({ title }) => title)).toEqual(["Pat and Ada", "Lee and Ada", "Kim and Ada", "Max and Ada", "Sam and Ada", "Tove Marrick and Ada"]);
    expect((await answer(`/api/conversations/${id}`)).body).toMatchObject({ conversation: { messages: messages.map((message, at) => ({ ...message, author: { name: ["Tove Marrick", "Ada"][at] } })) } });
    const search = await fetch(`${origin}/api/conversations/search`, { method: "POST", headers, body: JSON.stringify({ with: "tove marrick" }) });
    expect(await search.json()).toMatchObject({ match: { id } });
    expect(JSON.stringify((await answer("/api/conversations?limit=50", ben)).body)).not.toContain("Tove");
  });

  test("is a person with a page, an empty section where nothing was given, a hit in the search, and an address to write to", async () => {
    const { card, headers, origin, transportOrigin } = await started();
    await add({ kind: "person", id: "nela-brandvik", name: "Nela Brandvik", headline: "Keeper of the Tarn Point light", sections: { overview: [{ title: "About", lines: ["I count the gulls too."] }] } });
    const page = async (path: string) => (await fetch(`${origin}/reading/${path}`)).text();
    expect(await page("people/nela-brandvik")).toContain("Keeper of the Tarn Point light");
    expect(await card("people/nela-brandvik")).toContain("I count the gulls too.");
    expect(await page("people/nela-brandvik/education")).toContain("Nothing to see for now");
    expect(await card("search/people")).not.toContain("Nela");
    expect(await (await fetch(`${origin}/reading/cards/search/people?card=0&q=gull`)).text()).not.toContain("Nela");
    expect(await (await fetch(`${origin}/reading/cards/search/people?card=0&q=tarn`)).text()).toContain("Nela Brandvik");
    const person = (await (await fetch(`${transportOrigin}/changing/people/nela-brandvik`, { headers })).json()) as { readonly memberId: string };
    expect(person).toMatchObject({ firstName: "Nela", lastName: "Brandvik", relation: "none" });
    const sent = await fetch(`${transportOrigin}/changing/messages`, { method: "POST", headers, body: JSON.stringify({ to: person.memberId, text: "Hello", originToken: "one" }) });
    expect(sent.status).toBe(201);
  });

  test("is a company, and a job that its company counts and links", async () => {
    const { card, origin, headers, transportOrigin } = await started();
    await add(
      { kind: "company", id: "tarn-ropes", name: "Tarn Ropes", headline: "Ropes for small boats", sections: { posts: [{ title: "New shed", lines: ["Our second rope walk opens on 9 November."] }] } },
      { kind: "job", id: "4100000021", company: "tarn-ropes", name: "Rope Maker", headline: "Tarn Ropes, Tarn Point", lines: ["You splice by hand."] },
      { kind: "job", id: "4100000022", company: "mosslight-ferries", name: "Deck Hand", headline: "Mosslight Ferries, Port Hollin", lines: ["You tie knots in the dark."] },
    );
    expect(await card("companies/tarn-ropes/posts")).toContain("Our second rope walk opens on 9 November.");
    expect(await card("companies/tarn-ropes/jobs")).toMatch(/1 open job<.*\/reading\/jobs\/4100000021/u);
    expect(await card("companies/mosslight-ferries/jobs")).toMatch(/3 open jobs<.*Route Planner.*Hull Welder.*Deck Hand/u);
    expect(await card("jobs/4100000022")).toMatch(/You tie knots in the dark\..*\/reading\/companies\/mosslight-ferries/u);
    expect((await fetch(`${transportOrigin}/changing/jobs/4100000021/saved`, { method: "POST", headers, body: JSON.stringify({ saved: true }) })).status).toBe(204);
    expect(await (await fetch(`${origin}/reading/companies/quillfeather-works/jobs`)).text()).toContain("Nothing to see for now");
  });

  test("is a harbour in the list, with its phone number and its tides at another origin for everybody", async () => {
    const { answer, transportOrigin } = await started();
    await add({ kind: "harbour", id: "tarn-point", name: "Tarn Point", phone: "555 0191", highTides: ["01:13", "13:44"] });
    expect((await answer("/api/harbours")).body).toMatchObject({ harbours: [{ id: "port-hollin" }, { id: "skerry-bay" }, { id: "gull-reach" }, { id: "tarn-point", name: "Tarn Point" }] });
    expect(JSON.stringify((await answer("/api/harbours")).body)).not.toContain("555");
    expect((await answer("/api/harbours/tarn-point")).body).toEqual({ id: "tarn-point", name: "Tarn Point", phone: "555 0191" });
    expect(await (await fetch(`${transportOrigin}/tides`)).text()).toContain("<tr><th>Tarn Point</th><td>01:13</td><td>13:44</td></tr>");
  });

  test("is a parcel, and a saved job of one account", async () => {
    const { answer, ben, headers, origin, transportOrigin } = await started();
    const withDesk = { ...headers, ...desk };
    const { headers: cy } = await signIn(origin, "c");
    expect((await answer("/api/parcels/HX-2077", withDesk)).status).toBe(404);
    await add({ kind: "parcel", id: "HX-2077", place: "With the keeper at Tarn Point", due: "7 November" }, { kind: "saved", account: "a", job: "4100000003" });
    expect((await answer("/api/parcels/HX-2077", withDesk)).body).toEqual({ id: "HX-2077", place: "With the keeper at Tarn Point", due: "7 November" });
    const names = async (as?: typeof ben) => ((await answer("/api/saved", as)).body as { readonly jobs: ReadonlyArray<{ readonly id: string }> }).jobs.map(({ id }) => id);
    expect([await names(), await names(ben), await names(cy)]).toEqual([["4100000001", "4100000002", "4100000003"], ["4100000003"], []]);
    const save = (job: string, saved: boolean) => fetch(`${transportOrigin}/changing/jobs/${job}/saved`, { method: "POST", headers: ben, body: JSON.stringify({ saved }) });
    await save("4100000001", true);
    await save("4100000003", false);
    expect([await names(), await names(ben)]).toEqual([["4100000001", "4100000002", "4100000003"], ["4100000001"]]);
  });
});

test("an added entry stays at the site it was added to", async () => {
  fixture = await startSite();
  const other = await startSite();
  await add({ kind: "person", id: "nela-brandvik", name: "Nela Brandvik", headline: "Keeper", sections: {} });
  const { status } = await fetch(`${other.site.origin}/reading/people/nela-brandvik`, { redirect: "manual" });
  await other.close();
  expect(status).toBe(302);
});
