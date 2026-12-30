import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { Effect, Exit } from "effect";
import { composeToken, csrfOf, signIn, startSite } from "./harness.ts";
import { csrfHeader, fixedPorts, make, streamChunk, streamChunks, accountHeader } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const instant = (weekday: string, day: string, month: string, year: number, time: string) => {
  const [hours, minutes, seconds] = time.split(":").map(Number);
  const at = Date.UTC(year, months.indexOf(month), Number(day), hours, minutes, seconds);
  return weekdays[new Date(at).getUTCDay()]?.startsWith(weekday) ? at : Number.NaN;
};

const datePatterns = {
  "imf-fixdate": /^([A-Z][a-z]{2}), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/,
  rfc850: /^([A-Z][a-z]+day), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/,
  asctime: /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/,
} as const;

const parseRetryAfter = (form: keyof typeof datePatterns, value: string) => {
  const match = datePatterns[form].exec(value);
  if (match === null) return Number.NaN;
  const [, weekday = "", first = "", second = "", third = "", fourth = ""] = match;
  if (form === "imf-fixdate") return instant(weekday, first, second, Number(third), fourth);
  if (form === "rfc850") return instant(weekday, first, second, 2000 + Number(third), fourth);
  return instant(weekday, second.trim(), first, Number(fourth), third);
};

const blocksOf = (guide: string) =>
  guide.split(/\n{2,}/u).flatMap((block) => (/^ {4}\S/u.test(block) ? [block.split("\n").map((line) => line.trim()).join("\n").trim()] : []));

const sectionIn = async (page: Response, id: string) => {
  const title: string[] = [];
  const blocks: string[] = [];
  await new HTMLRewriter()
    .on(`section#${id} h1`, { text: ({ text }) => void title.push(text) })
    .on(`section#${id} pre`, { element: () => void blocks.push(""), text: ({ text }) => void blocks.push((blocks.pop() ?? "") + text) })
    .transform(page)
    .text();
  return { title: title.join(""), blocks: blocks.map((block) => block.trim().replaceAll("&quot;", '"')) };
};

describe("fixture site routes", () => {
  test.each([
    ["/en/docs", "local", "local.md"],
    ["/en/docs", "tailscale", "tailscale.md"],
    ["/en/docs/leave", "client", "leave-client.md"],
    ["/en/docs/leave", "remote", "leave-remote.md"],
  ])("serves %s with the section %s that holds the title and every command of docs/guides/%s", async (path, section, file) => {
    const guide = readFileSync(new URL(`../../docs/guides/${file}`, import.meta.url), "utf8");
    const page = await fetch(`${fixture.site.origin}${path}`);
    expect([page.status, page.headers.get("content-type")]).toEqual([200, "text/html"]);
    const seen = await sectionIn(page, section);
    expect(seen).toEqual({ title: guide.split("\n")[0]?.replace("# ", "") ?? "", blocks: blocksOf(guide) });
    expect(seen.blocks.length).toBeGreaterThan(0);
  });

  test("answers 429 with Retry-After in each form, 120 seconds ahead", async () => {
    const { origin } = fixture.site;
    const earliest = Math.floor(Date.now() / 1000) * 1000;
    const seconds = await fetch(`${origin}/api/limited/seconds`);
    const dates = await Promise.all((["imf-fixdate", "rfc850", "asctime"] as const).map(async (form) => ({ form, response: await fetch(`${origin}/api/limited/${form}`) })));
    const latest = Date.now();

    expect(seconds.status).toBe(429);
    expect(seconds.headers.get("retry-after")).toBe("120");
    for (const { form, response } of dates) {
      const at = parseRetryAfter(form, response.headers.get("retry-after") ?? "");
      expect({ form, status: response.status, inWindow: at >= earliest + 120_000 && at <= latest + 120_000 }).toEqual({ form, status: 429, inWindow: true });
    }
    expect(await fixture.run(fixture.site.count("limited"))).toEqual({ requests: 4, effects: 0, misdirected: 0 });
  });

  test("holds a stalled answer before or after its beginning until its release, on both origins and by its name", async () => {
    const { origin, secondOrigin, stall } = fixture.site;
    const [begun, whole, other] = await Promise.all([stall("begun"), stall("whole"), stall("other")].map(fixture.run));
    const page = await fetch(`${secondOrigin}/stalled/begun?as=page&begun`);
    const reader = page.body?.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader?.read();
    let isAnswered = false;
    const answer = fetch(`${origin}/stalled/whole`).then((response) => {
      isAnswered = true;
      return response.text();
    });
    await fixture.run(whole!.reached);
    await fixture.run(other!.release);
    expect([page.headers.get("content-type"), first?.value?.includes("Begun"), isAnswered, await (await fetch(`${origin}/stalled/other`)).text()]).toEqual(["text/html; charset=utf-8", true, false, "begunended"]);
    await fixture.run(whole!.release);
    await fixture.run(begun!.release);
    expect([await answer, (await reader?.read())?.value]).toEqual(["begunended", "<p>Ended</p></body></html>"]);
  });

  test("redirects with 302, 307 and a chain to the second origin", async () => {
    const { origin, secondOrigin } = fixture.site;

    const found = await fetch(`${origin}/redirect/302`, { redirect: "manual" });
    const temporary = await fetch(`${origin}/redirect/307`, { method: "POST", body: "kept", redirect: "manual" });
    const chain = await fetch(`${origin}/redirect/chain`, { redirect: "manual" });
    const chainNext = await fetch(new URL(chain.headers.get("location") ?? "", origin), { redirect: "manual" });

    expect([found.status, found.headers.get("location")]).toEqual([302, `${secondOrigin}/landing`]);
    expect([temporary.status, temporary.headers.get("location")]).toEqual([307, `${secondOrigin}/landing`]);
    expect([chain.status, chain.headers.get("location")]).toEqual([302, "/redirect/chain/next"]);
    expect([chainNext.status, chainNext.headers.get("location")]).toEqual([307, `${secondOrigin}/landing`]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);

    const followed = await fetch(`${origin}/redirect/chain`);

    expect([followed.status, await followed.text()]).toEqual([200, "second origin"]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(1);
    expect((await fixture.run(fixture.site.count("redirect"))).requests).toBe(6);
  });

  test("sends a signed-out visitor of the start page to the second origin once asked to, and keeps a signed-in one", async () => {
    const { origin, secondOrigin } = fixture.site;
    const { cookie } = await signIn(origin, "a");
    const visit = async (headers: Record<string, string> = {}) => {
      const response = await fetch(`${origin}/`, { headers, redirect: "manual" });
      return [response.status, response.headers.get("location")];
    };

    expect(await visit()).toEqual([200, null]);
    await fixture.run(fixture.site.sendSignedOutAway);
    expect([await visit(), await visit({ cookie })]).toEqual([
      [302, `${secondOrigin}/landing`],
      [200, null],
    ]);
  });

  test("redirects the probe routes to a checkpoint path, a login path, a checkpoint path on the second origin and both in turn", async () => {
    const { origin, secondOrigin } = fixture.site;
    const located = async (path: string) => {
      const response = await fetch(`${origin}${path}`, { redirect: "manual" });
      return [response.status, response.headers.get("location")];
    };

    expect(await located("/probe/checkpoint")).toEqual([302, "/checkpoint/challenge/token-7"]);
    expect(await located("/probe/login")).toEqual([302, "/login"]);
    expect(await located("/probe/foreign-checkpoint")).toEqual([302, `${secondOrigin}/checkpoint/challenge/token-7`]);
    expect([await located("/probe/alternate"), await located("/probe/alternate")]).toEqual([
      [302, "/checkpoint/challenge/token-7"],
      [302, "/login"],
    ]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);
  });

  test("answers an address without a route with 404 and a page, so that Chrome shows it in place of its own error page", async () => {
    const page = await fetch(`${fixture.site.origin}/no/such/page`);
    expect({ status: page.status, type: page.headers.get("content-type"), heading: /<h1>(.*)<\/h1>/u.exec(await page.text())?.[1] }).toEqual({ status: 404, type: "text/html", heading: "Not found" });
  });

  test("serves a service worker for the origin's root scope", async () => {
    const { origin } = fixture.site;

    const script = await fetch(`${origin}/sw.js`);
    const page = await fetch(`${origin}/worker`);

    expect(script.headers.get("content-type")).toStartWith("text/javascript");
    expect(script.headers.get("service-worker-allowed")).toBe("/");
    expect(await script.text()).toContain(`addEventListener("fetch"`);
    expect(await page.text()).toContain(`navigator.serviceWorker.register("/sw.js", { scope: "/" })`);
    expect(await fixture.run(fixture.site.count("worker"))).toEqual({ requests: 2, effects: 0, misdirected: 0 });
  });
});

describe("fixture site stream", () => {
  test("records a stream the client cancels apart from one the client reads to the end", async () => {
    const { origin } = fixture.site;
    const reader = (await fetch(`${origin}/api/stream`)).body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await Bun.sleep(300);
    const cancelled = await fixture.run(fixture.site.streamEnds);
    const whole = await (await fetch(`${origin}/api/stream`)).arrayBuffer();
    await Bun.sleep(100);
    expect({ cancelled, whole: whole.byteLength, ends: await fixture.run(fixture.site.streamEnds), requests: (await fixture.run(fixture.site.count("stream"))).requests }).toEqual({
      cancelled: { cancelled: 1, completed: 0 },
      whole: streamChunk * streamChunks,
      ends: { cancelled: 1, completed: 1 },
      requests: 2,
    });
  }, 30_000);
});

type Slot = { readonly from: "input" | "auth" | "role" | "binding"; readonly field?: string; readonly value?: string };
type Operand = { readonly from: "input" | "role" | "binding" | "const"; readonly field?: string; readonly value?: unknown };
type Declared = {
  readonly origin: string;
  readonly method: string;
  readonly path: string;
  readonly request?: {
    readonly query?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: { readonly kind: "json"; readonly value: unknown };
    readonly slots?: Readonly<Record<string, Slot>>;
  };
  readonly projection: string | Readonly<Record<string, string>>;
  readonly subject?: string;
  readonly paging?: { readonly next: string };
  readonly evidence?: { readonly end: string; readonly epoch?: string };
  readonly rows?: ReadonlyArray<{ readonly pointer: string; readonly entity: string }>;
  readonly effect: "read" | "write";
  readonly outcomes?: ReadonlyArray<{ readonly status: number | ReadonlyArray<number>; readonly equal?: Readonly<Record<string, Operand>>; readonly outcome: string }>;
};

const recipe = JSON.parse(readFileSync(new URL("./recipe/recipe.json", import.meta.url), "utf8")) as { readonly operations: Readonly<Record<string, Declared>> };
const openRecipe = JSON.parse(readFileSync(new URL("./open/recipe.json", import.meta.url), "utf8")) as { readonly operations: Readonly<Record<string, Declared>> };
const recordedCases = (JSON.parse(readFileSync(new URL("./recipe/cases.json", import.meta.url), "utf8")) as { readonly cases: ReadonlyArray<{ readonly tool: string; readonly exchanges: ReadonlyArray<{ readonly repeat?: { readonly status: number; readonly json: object } }> }> }).cases;
const recipeOrigins = { primary: "http://127.0.0.1:8787", transport: "http://127.0.0.1:8788" };

const at = (body: unknown, fragment: string) =>
  fragment
    .slice(2)
    .split("/")
    .filter((token) => token !== "")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((node, key) => (typeof node === "object" && node !== null && Object.hasOwn(node, key) ? (node as Readonly<Record<string, unknown>>)[key] : undefined), body);

const inputs: Readonly<Record<string, string>> = { id: "c-1", conversation: "c-1", with: "pat" };

const called = async (declared: Declared, values: { readonly cookie: string; readonly csrf: string; readonly token: string; readonly receipt: string }) => {
  const origin = declared.origin === recipeOrigins.transport ? fixture.site.transportOrigin : fixture.site.origin;
  const slots = declared.request?.slots ?? {};
  const valueOf = (name: string): string | undefined => {
    const slot = slots[name];
    if (slot === undefined) return undefined;
    if (slot.from === "auth") return values.csrf;
    if (slot.from === "binding") return "a";
    if (slot.from === "role") return slot.field === "token" ? values.token : "c-1";
    if (slot.field === "id" && declared.path.startsWith("/api/receipts/")) return values.receipt;
    return slot.field === undefined ? undefined : (inputs[slot.field] ?? (slot.field === "text" ? "contract" : undefined));
  };
  const fill = (template: string) => template.replaceAll(/\{([^{}]*)\}/gu, (_, name: string) => encodeURIComponent(valueOf(name) ?? ""));
  const filled = (value: unknown): unknown =>
    typeof value === "string" ? fill(value) : Array.isArray(value) ? value.map(filled) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, filled(item)])) : value;
  const url = new URL(fill(declared.path), origin);
  for (const { name, value } of declared.request?.query ?? []) {
    const slot = /^\{([^{}]*)\}$/u.exec(value)?.[1];
    if (slot === undefined || valueOf(slot) !== undefined) url.searchParams.append(name, fill(value));
  }
  const headers = { cookie: values.cookie, ...Object.fromEntries(Object.entries(declared.request?.headers ?? {}).map(([name, template]) => [name, fill(template)])) };
  const body = declared.request?.body === undefined ? undefined : JSON.stringify(filled(declared.request.body.value));
  const response = await fetch(url, { method: declared.method, headers, ...(body === undefined ? {} : { body }) });
  return { status: response.status, body: (await response.json()) as unknown };
};

const projected = (declared: Declared, body: unknown) => {
  const projection = typeof declared.projection === "string" ? at(body, declared.projection) : Object.fromEntries(Object.entries(declared.projection).map(([name, fragment]) => [name, at(body, fragment)]));
  return projection !== undefined && (typeof declared.projection === "string" || Object.values(projection as object).every((value) => value !== undefined)) ? projection : undefined;
};

describe("fixture site route contract", () => {
  test("answers GET /session on both origins with the signed-in account or 401, and counts each request at its own origin", async () => {
    const { origin, transportOrigin } = fixture.site;
    const ada = await signIn(origin, "a");
    const session = async (at: string, cookie: string) => {
      const response = await fetch(`${at}/session`, { headers: { cookie } });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const observed = {
      origin: [await session(origin, ada.cookie), await session(origin, "")],
      transport: [await session(transportOrigin, ada.cookie), await session(transportOrigin, "")],
      counted: await fixture.run(Effect.all([fixture.site.requestsAt("origin", "session"), fixture.site.requestsAt("transport", "session"), Effect.map(fixture.site.count("session"), ({ requests }) => requests)])),
    };
    const answers = [
      { status: 200, body: { account: { id: "a", name: "Ada" } } },
      { status: 401, body: { error: "signed-out" } },
    ];
    expect(observed).toEqual({ origin: answers, transport: answers, counted: [3, 2, 5] });
  });

  test("answers each operation of the fixture recipe on its declared origin, path and request with its declared subject, projection, page and outcome fields", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const receiptToken = await composeToken(fixture.site.origin, ada.cookie, "c-1");
    await fetch(`${fixture.site.origin}/api/conversations/c-1/messages`, { method: "POST", headers: ada.headers, body: JSON.stringify({ text: "seed", token: receiptToken }) });
    const observed = [];
    for (const [name, declared] of Object.entries(recipe.operations)) {
      const composePath = declared.origin === recipeOrigins.transport ? "/transport/compose" : "/api/compose";
      const token = declared.effect === "write" ? await composeToken(declared.origin === recipeOrigins.transport ? fixture.site.transportOrigin : fixture.site.origin, ada.cookie, "c-1", composePath) : "";
      const { status, body } = await called(declared, { cookie: ada.cookie, csrf: ada.csrf, token, receipt: "c-1-m4" });
      const projection = projected(declared, body);
      const committed = declared.outcomes?.find(({ outcome }) => outcome === "committed");
      const operand = (value: Operand) => (value.from === "binding" ? "a" : value.from === "role" ? token : value.from === "input" ? "c-1" : value.value);
      observed.push({
        name,
        status,
        subject: declared.subject === undefined ? null : at(body, declared.subject),
        projected: projection !== undefined,
        rows: (declared.rows ?? []).every(({ pointer }) => Array.isArray(at(projection, pointer))),
        next: declared.paging === undefined ? null : at(body, declared.paging.next) !== undefined,
        end: declared.evidence === undefined ? null : typeof at(body, declared.evidence.end) === "boolean",
        epoch: declared.evidence?.epoch === undefined ? null : at(body, declared.evidence.epoch) !== undefined,
        committed: committed === undefined ? null : Object.entries(committed.equal ?? {}).every(([fragment, value]) => at(body, fragment) === operand(value)),
      });
    }
    expect(observed).toEqual(
      Object.entries(recipe.operations).map(([name, declared]) => ({
        name,
        status: declared.effect === "write" ? 201 : 200,
        subject: declared.subject === undefined ? null : "a",
        projected: true,
        rows: true,
        next: declared.paging === undefined ? null : true,
        end: declared.evidence === undefined ? null : true,
        epoch: declared.evidence?.epoch === undefined ? null : true,
        committed: declared.outcomes === undefined ? null : true,
      })),
    );
  });

  test("answers a repeated write of each write operation with the reply that the recipe's cases record, and applies it once", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const observed = [];
    for (const [operation, tool, origin, path] of [["sendMessage", "send_message", fixture.site.origin, "/api/compose"], ["transportWrite", "send_transport", fixture.site.transportOrigin, "/transport/compose"]] as const) {
      const declared = recipe.operations[operation];
      if (declared === undefined) throw new Error(`The recipe declares no operation ${operation}.`);
      const token = await composeToken(origin, ada.cookie, "c-1", path);
      const write = () => called(declared, { cookie: ada.cookie, csrf: ada.csrf, token, receipt: "" });
      const [first, second] = [await write(), await write()];
      const recorded = recordedCases.filter((replayCase) => replayCase.tool === tool).flatMap(({ exchanges }) => exchanges.flatMap(({ repeat }) => (repeat === undefined ? [] : [repeat])));
      observed.push({ first: first.status, second: [{ status: second.status, json: second.body }], recorded: recorded.map(({ status, json }) => ({ status, json: Object.fromEntries(Object.entries(json).map(([name, value]) => [name, value === "t-1" ? token : value])) })) });
    }
    expect(observed.map(({ first }) => first)).toEqual([201, 201]);
    expect(observed.map(({ second }) => second)).toEqual(observed.map(({ recorded }) => recorded));
    expect(await fixture.run(Effect.all([fixture.site.count("send"), fixture.site.count("transport")]))).toEqual([
      { requests: 2, effects: 1, misdirected: 0 },
      { requests: 2, effects: 1, misdirected: 0 },
    ]);
  });

  test("names the fixed origins of the fixture recipe as the fixed ports of the site", () => {
    const origins = new Set(Object.values(recipe.operations).map(({ origin }) => origin));
    expect([...origins].toSorted()).toEqual([`http://127.0.0.1:${fixedPorts.origin}`, `http://127.0.0.1:${fixedPorts.transport}`]);
  });

  test("keeps the conversation c-1 of A and of B apart and pages each account at its own size with a body cursor", async () => {
    const { origin } = fixture.site;
    const [ada, ben, cy] = await Promise.all((["a", "b", "c"] as const).map((account) => signIn(origin, account)));
    const titleOf = async (cookie: string) => ((await (await fetch(`${origin}/api/conversations/c-1`, { headers: { cookie } })).json()) as { account: string; conversation: { title: string } });
    expect([await titleOf(ada?.cookie ?? ""), await titleOf(ben?.cookie ?? "")].map(({ account, conversation }) => ({ account, title: conversation.title }))).toEqual([
      { account: "a", title: "Pat and Ada" },
      { account: "b", title: "Pat and Ben" },
    ]);
    const first = (await (await fetch(`${origin}/api/conversations`, { headers: { cookie: cy?.cookie ?? "" } })).json()) as { items: unknown[]; next: string; end: boolean; epoch: number };
    const second = (await (await fetch(`${origin}/api/conversations?cursor=${first.next}`, { headers: { cookie: cy?.cookie ?? "" } })).json()) as { items: Array<{ id: string }>; next: string | null; end: boolean; epoch: number };
    expect({ first: [first.items.length, first.next, first.end, first.epoch], second: [second.items.map(({ id }) => id), second.next, second.end, second.epoch] }).toEqual({
      first: [15, "15", false, 1],
      second: [["c-16"], null, true, 1],
    });
  });

  test("links message pages by a relative next link on the same path", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const body = (await (await fetch(`${fixture.site.origin}/api/conversations/c-1/messages`, { headers: { cookie: ada.cookie } })).json()) as { next: string };
    const resolved = new URL(body.next, `${fixture.site.origin}/api/conversations/c-1/messages`);
    expect({ next: body.next, path: resolved.pathname, after: resolved.searchParams.get("after") }).toEqual({ next: "messages?after=c-1-m2", path: "/api/conversations/c-1/messages", after: "c-1-m2" });
  });

  test("serves a conversation under its legacy id to its owner alone", async () => {
    const [ada, ben] = await Promise.all([signIn(fixture.site.origin, "a"), signIn(fixture.site.origin, "b")]);
    const read = (cookie: string) => fetch(`${fixture.site.origin}/api/conversations/old-4`, { headers: { cookie } });
    const own = (await (await read(ada.cookie)).json()) as { conversation: { id: string; legacyId: string } };
    expect({ own: [own.conversation.id, own.conversation.legacyId], other: (await read(ben.cookie)).status }).toEqual({ own: ["c-4", "old-4"], other: 404 });
  });

  test("reports a named, a nameless and a missing author, and an unknown direction", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const messagesOf = async (id: string) => (await fixture.run(fixture.site.messages("a", id))).map(({ author, direction }) => ({ author: author ?? "absent", direction }));
    expect({ first: await messagesOf("c-1"), third: await messagesOf("c-3") }).toEqual({
      first: [
        { author: { id: "p-1", name: "Pat" }, direction: "in" },
        { author: { id: "a", name: "Ada" }, direction: "out" },
        { author: { id: "p-1", name: null }, direction: "in" },
      ],
      third: [
        { author: { id: "p-3", name: "Kim" }, direction: "in" },
        { author: "absent", direction: "out" },
        { author: "absent", direction: null },
      ],
    });
    const search = (peer: string) => fetch(`${fixture.site.origin}/api/conversations/search`, { method: "POST", headers: { cookie: ada.cookie }, body: JSON.stringify({ with: peer }) });
    expect({ found: await (await search("Lee")).json(), missing: (await search("zoe")).status }).toEqual({ found: { account: "a", match: { id: "c-2" } }, missing: 404 });
  });

  test("binds a compose token to its account, conversation and single call", async () => {
    const { origin } = fixture.site;
    const [ada, ben] = await Promise.all([signIn(origin, "a"), signIn(origin, "b")]);
    const post = (headers: Readonly<Record<string, string>>, token: string) => fetch(`${origin}/api/conversations/c-1/messages`, { method: "POST", headers, body: JSON.stringify({ text: "x", token }) });
    const refusal = async (response: Response) => ({ status: response.status, body: await response.json() });
    const spent = await composeToken(origin, ada.cookie, "c-1");
    expect((await post(ada.headers, spent)).status).toBe(201);
    const otherConversation = await composeToken(origin, ada.cookie, "c-2");
    const otherAccount = await composeToken(origin, ben.cookie, "c-1");
    expect([await refusal(await post(ada.headers, spent)), await refusal(await post(ada.headers, otherConversation)), await refusal(await post(ada.headers, otherAccount))]).toEqual(
      [{ error: "token-used", token: spent }, ...[otherConversation, otherAccount].map((token) => ({ error: "token", applied: false, token }))].map((body) => ({ status: 409, body })),
    );
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 4, effects: 1, misdirected: 0 });
  });

  test("refuses a write for another subject before it spends the token, with a reply that names no subject", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");
    const post = (subject: string) => fetch(`${fixture.site.origin}/api/conversations/c-1/messages`, { method: "POST", headers: { ...ada.headers, [accountHeader]: subject }, body: JSON.stringify({ text: "x", token }) });
    const refused = await post("b");
    expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 412, body: { error: "account-mismatch" } });
    expect((await post("a")).status).toBe(201);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 2, effects: 1, misdirected: 0 });
  });
});

describe("fixture site open routes", () => {
  const stations = [
    { id: "s-1", name: "Central" },
    { id: "s-2", name: "Harbour" },
  ];
  const requests = (operation: "status" | "stations" | "session") => Effect.map(fixture.site.count(operation), ({ requests }) => requests);
  const json = async (response: Response) => ({ status: response.status, body: (await response.json()) as unknown });

  test("answers each operation of the open recipe without a cookie with 200 and its projection, and counts each under its own operation name", async () => {
    const observed = [];
    for (const [name, declared] of Object.entries(openRecipe.operations)) {
      const { status, body } = await json(await fetch(new URL(declared.path, fixture.site.origin)));
      observed.push({ name, status, projected: projected(declared, body) !== undefined });
    }
    expect({ observed, counted: await fixture.run(Effect.all([requests("status"), requests("stations"), requests("session")])) }).toEqual({
      observed: [
        { name: "status", status: 200, projected: true },
        { name: "stations", status: 200, projected: true },
      ],
      counted: [1, 1, 0],
    });
  });

  test("answers the stations as public without a session and as the account's name with one", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const read = async (cookie: string) => json(await fetch(`${fixture.site.origin}/open/stations`, { headers: { cookie } }));
    expect([await read(""), await read(ada.cookie)]).toEqual([
      { status: 200, body: { viewer: "public", stations } },
      { status: 200, body: { viewer: "Ada", stations } },
    ]);
  });

  test("answers the consent probe with 403 without the cookie consent=yes and 200 with it", async () => {
    const consent = async (cookie: string) => json(await fetch(`${fixture.site.origin}/open/consent`, { headers: { cookie } }));
    expect({ answers: [await consent(""), await consent("consent=no"), await consent("consent=yes")], counted: await fixture.run(requests("status")) }).toEqual({
      answers: [
        { status: 403, body: { error: "consent" } },
        { status: 403, body: { error: "consent" } },
        { status: 200, body: { status: "open" } },
      ],
      counted: 3,
    });
  });

  test("signs the profile in as a by a navigation, with a session cookie that lasts 3600 seconds", async () => {
    const navigated = await fetch(`${fixture.site.origin}/open/sign-in`, { redirect: "manual" });
    const [setCookie = ""] = navigated.headers.getSetCookie();
    const cookie = setCookie.split(";")[0] ?? "";
    expect({
      status: navigated.status,
      type: navigated.headers.get("content-type"),
      attributes: setCookie.split("; ").slice(1).toSorted(),
      session: await json(await fetch(`${fixture.site.origin}/session`, { headers: { cookie } })),
      stations: await json(await fetch(`${fixture.site.origin}/open/stations`, { headers: { cookie } })),
    }).toEqual({
      status: 200,
      type: "text/html",
      attributes: ["HttpOnly", "Max-Age=3600", "Path=/", "SameSite=Lax"],
      session: { status: 200, body: { account: { id: "a", name: "Ada" } } },
      stations: { status: 200, body: { viewer: "Ada", stations } },
    });
  });

  test("the sign-in page asks the browser for /open/seen, and the fixture counts that request only when it carries a live session", async () => {
    const navigated = await fetch(`${fixture.site.origin}/open/sign-in`, { redirect: "manual" });
    const cookie = navigated.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const seen = async (header: string) => (await fetch(`${fixture.site.origin}/open/seen`, { headers: { cookie: header } })).status;
    expect({
      asks: (await navigated.text()).includes(`<img src="/open/seen"`),
      answers: [await seen(""), await seen("sid=unknown"), await seen(cookie)],
      counted: await fixture.run(Effect.map(fixture.site.count("seen"), ({ requests }) => requests)),
    }).toEqual({ asks: true, answers: [204, 204, 204], counted: 1 });
  });

  test("the page after the popup sign-in carries a cookie that lasts 3600 seconds and signs the profile in as a", async () => {
    const finished = await fetch(`${fixture.site.origin}/open/connect/finish`, { redirect: "manual" });
    const [setCookie = ""] = finished.headers.getSetCookie();
    expect({
      status: finished.status,
      attributes: setCookie.split("; ").slice(1).toSorted(),
      stations: await json(await fetch(`${fixture.site.origin}/open/stations`, { headers: { cookie: setCookie.split(";")[0] ?? "" } })),
    }).toEqual({ status: 200, attributes: ["HttpOnly", "Max-Age=3600", "Path=/", "SameSite=Lax"], stations: { status: 200, body: { viewer: "Ada", stations } } });
  });

  test("counts a page request with the cookie of a for a, and no request for b", async () => {
    const { cookie } = await signIn(fixture.site.origin, "a");
    const requestsOf = () => fixture.run(Effect.all([fixture.site.requestsOf("a"), fixture.site.requestsOf("b")]));
    const before = await requestsOf();
    await fetch(`${fixture.site.origin}/`, { headers: { cookie } });
    expect({ before, after: await requestsOf() }).toEqual({ before: [0, 0], after: [1, 0] });
  });

  test("holds an open status request before its answer until the hold is released", async () => {
    const hold = await fixture.run(fixture.site.hold("status", "before"));
    const answered = fetch(`${fixture.site.origin}/open/status`).then((response) => response.status);
    await fixture.run(hold.reached);
    const early = await Promise.race([answered, Bun.sleep(300).then(() => "held")]);
    await fixture.run(hold.release);
    expect({ early, answered: await answered }).toEqual({ early: "held", answered: 200 });
  });
});

describe("fixture site options", () => {
  const started: Array<Awaited<ReturnType<typeof startSite>>> = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((site) => site.close()));
  });
  const start = async (options: Parameters<typeof startSite>[0]) => {
    const site = await startSite(options);
    started.push(site);
    return site;
  };
  const write = (origin: string, headers: Readonly<Record<string, string>>, token: string) =>
    fetch(`${origin}/api/conversations/c-1/messages`, { method: "POST", headers, body: JSON.stringify({ text: "x", token }) });

  test("quotes the CSRF cookie and takes the unquoted value in the header", async () => {
    const { site } = await start({ csrf: { quoted: true } });
    const ada = await signIn(site.origin, "a");
    const raw = ada.response.headers.getSetCookie().find((header) => header.startsWith("csrf="))?.split(";")[0] ?? "";
    expect(raw).toBe(`csrf="${ada.csrf}"`);
    expect((await write(site.origin, { ...ada.headers, [csrfHeader]: `"${ada.csrf}"` }, await composeToken(site.origin, ada.cookie, "c-1"))).status).toBe(403);
    expect((await write(site.origin, ada.headers, await composeToken(site.origin, ada.cookie, "c-1"))).status).toBe(201);
  });

  test("escapes the CSRF cookie with a literal %2B and takes the cookie text in the header", async () => {
    const { site } = await start({ csrf: { escaped: true } });
    const ada = await signIn(site.origin, "a");
    expect(ada.csrf.endsWith("%2B")).toBe(true);
    expect((await write(site.origin, { ...ada.headers, [csrfHeader]: decodeURIComponent(ada.csrf) }, await composeToken(site.origin, ada.cookie, "c-1"))).status).toBe(403);
    expect((await write(site.origin, ada.headers, await composeToken(site.origin, ada.cookie, "c-1"))).status).toBe(201);
  });

  test("marks the CSRF cookie HttpOnly on request", async () => {
    const { site } = await start({ csrf: { httpOnly: true } });
    const ada = await signIn(site.origin, "a");
    expect(ada.response.headers.getSetCookie().find((header) => header.startsWith("csrf="))?.toLowerCase()).toContain("httponly");
  });

  test("rotates the CSRF cookie after each write, so the earlier value is refused", async () => {
    const { site } = await start({ csrf: { rotating: true } });
    const ada = await signIn(site.origin, "a");
    const first = await write(site.origin, ada.headers, await composeToken(site.origin, ada.cookie, "c-1"));
    const rotated = csrfOf(first) ?? "";
    const stale = await write(site.origin, ada.headers, await composeToken(site.origin, ada.cookie, "c-1"));
    const fresh = await write(site.origin, { ...ada.headers, [csrfHeader]: rotated }, await composeToken(site.origin, ada.cookie, "c-1"));
    expect({ first: first.status, changed: rotated !== "" && rotated !== ada.csrf, stale: stale.status, fresh: fresh.status }).toEqual({ first: 201, changed: true, stale: 403, fresh: 201 });
  });

  test("refuses connections at both origins while it is stopped, and serves the same sessions there after its start", async () => {
    const { site, run } = await start({});
    const ada = await signIn(site.origin, "a");
    const status = (origin: string) => fetch(`${origin}/session`, { headers: { cookie: ada.cookie } }).then((response) => response.status, () => "refused");
    const both = async () => [await status(site.origin), await status(site.transportOrigin)];
    const before = await both();
    await run(site.stop);
    const stopped = await both();
    await run(site.start);
    expect({ before, stopped, after: await both() }).toEqual({ before: [200, 200], stopped: ["refused", "refused"], after: [200, 200] });
  });

  test("refuses to start on a held port and leaves its holder serving", async () => {
    const holder = createServer((socket) => socket.end("held"));
    const port = await new Promise<number>((resolve) => holder.listen(0, "127.0.0.1", () => resolve((holder.address() as { port: number }).port)));
    try {
      const exit = await Effect.runPromiseExit(Effect.scoped(make({ ports: { origin: port, transport: 0 } })));
      const reason = Exit.isFailure(exit) ? exit.cause.reasons.find((candidate) => candidate._tag === "Fail") : undefined;
      const failure = reason?._tag === "Fail" && reason.error._tag === "PortHeld" ? { tag: reason.error._tag, port: reason.error.port } : undefined;
      const greeting = await new Promise<string>((resolve) => {
        const socket = Bun.connect({ hostname: "127.0.0.1", port, socket: { data: (_, data) => resolve(Buffer.from(data).toString()), open: () => {} } });
        void socket;
      });
      expect({ failure, greeting }).toEqual({ failure: { tag: "PortHeld", port }, greeting: "held" });
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });
});

describe("fixture site routes for a recording", () => {
  const post = async (path: string, body: string, type = "application/json") => {
    const response = await fetch(`${fixture.site.origin}${path}`, { method: "POST", headers: { "content-type": type }, body });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const invalid = { status: 400, body: { error: "invalid-body" } };

  test("answer the typed text of a query, a path, a JSON body and a form body, and refuse a request without one", async () => {
    const text = "hello wör/ld & more";
    const read = async (path: string) => {
      const response = await fetch(`${fixture.site.origin}${path}`);
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const encoded = encodeURIComponent(text);
    const form = "application/x-www-form-urlencoded";
    const answers = [await read(`/typing/query?lang=en&q=${encoded}`), await read(`/typing/path/${encoded}`), await post("/typing/json", JSON.stringify({ text })), await post("/typing/form", new URLSearchParams({ lang: "en", q: text }).toString(), form)];
    expect(answers).toEqual(Array.from({ length: 4 }, () => ({ status: 200, body: { asked: text, hits: [] } })));
    expect([await read("/typing/query"), await post("/typing/json", "{}"), await post("/typing/form", "lang=en", form)]).toEqual([invalid, invalid, invalid]);
  });

  test("count each element of a batch on its own counter, and apply nothing of a batch with an invalid element", async () => {
    const raise = (...names: ReadonlyArray<string>) => post("/api/batch", JSON.stringify(names.map((name) => ({ raise: name }))));
    const answers = [await raise("counter-one", "counter-two", "counter-one"), await raise("counter-one", "counter-three"), await raise()];
    const effects = await fixture.run(Effect.all([fixture.site.count("counter-one"), fixture.site.count("counter-two"), fixture.site.count("batch")]));
    expect({ answers, effects: effects.map((counted) => counted.effects), batches: effects[2]?.requests }).toEqual({
      answers: [
        { status: 200, body: [{ raise: "counter-one", raised: 1 }, { raise: "counter-two", raised: 1 }, { raise: "counter-one", raised: 2 }] },
        invalid,
        invalid,
      ],
      effects: [2, 1, 0],
      batches: 3,
    });
  });

  test("answer a body of the asked size up to one byte above 8 MiB", async () => {
    const above = 8 * 1024 * 1024 + 1;
    const size = async (bytes: number) => {
      const response = await fetch(`${fixture.site.origin}/large/${bytes}`);
      return [response.status, response.status === 200 ? (await response.arrayBuffer()).byteLength : 0];
    };
    expect([await size(0), await size(above), await size(above + 1)]).toEqual([[200, 0], [200, above], [400, 0]]);
  });
});
