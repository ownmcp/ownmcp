import { describe, expect, test } from "bun:test";
import { type Exchange, recorded, site, written } from "../test/feed.ts";
import { withMarks } from "./marks.ts";
import { makeMarks, type Marks } from "./recorder.ts";

const json = { "content-type": "application/json" };

const stored = async (body: string, marks?: Marks) => {
  const { requests } = await recorded(marks === undefined ? {} : { marks }, [{ id: "r", body }]);
  const received = requests[0]?.received;
  return received !== undefined && "text" in received ? String(received.text) : undefined;
};

const addressOf = async (url: string) => String((await recorded({}, [{ id: "r", url }])).requests[0]?.address);

test.each([
  ["dates", ["2026-12-27T10:15:30.1234567Z", "2026-12-27T10%3A15%3A30.123456789Z", "2026-12-27T10:15:30.1234567+01:00", "2026-12-27T101530Z", "2026-12-27", "2026-12-27T10:15:30.123Z", "20261227T101530Z", "report-20261227T101530Z.csv", "Sun, 27 Dec 2026 10:15:30 GMT"]],
  ["versions", ["1.22.333", "v2.0.0-beta.11", "10.4.1-rc2", "v20261227"]],
  ["words with a number", ["dashboard2", "address1", "Paragraph12", "iPhone15", "getUserById"]],
  ["names of products and routes", ["iphone-15-pro-256gb", "laptop-16gb-512gb-silver", "/api/v2/orders/items", "level3-heading2", "utf8mb4_general_ci"]],
  ["numbers", ["4915112345678", "1766840000000"]],
  ["addresses of the site", ["https://d1a2b3c4e5f6g7.cdn.example/start", "//d1a2b3c4e5f6g7.cdn.example/x.js"]],
  ["paths and words with a plus", ["images/2026/summer-shoes", "blue+shoes+size42", "address1/street/number", "GetUser/Paragraph12/open"]],
])("%s stay", async (_, values) => {
  const body = JSON.stringify({ values });
  expect(await stored(body)).toBe(body);
});

test("a text that begins the same address again and again takes no longer than its length", () => {
  const text = ":%252F%25252Fz".repeat(40_000);
  const begun = performance.now();
  expect(withMarks(text, makeMarks("s"))).toBe(text);
  expect(performance.now() - begun).toBeLessThan(1_500);
});

const [padded, sliced, plus, forAddress] = [written("pQ9xT3v", "B7nI"), written("aB3d/Ef9", "h/Ij7K/w/Lm2N"), written("oT9q4xW+Z8x1a", "+kQ7mP2vL"), written("pQ9xT3v", "-B7nI2")];

test.each([
  ["Base64 with padding in an element", `<Ref>${padded}=</Ref>`, "<Ref>[value:s:1]=</Ref>"],
  ["Base64 with padding and a part that reads like a word", JSON.stringify([written("Zx81/kQ7m", "P2vLaB=")]), `["[value:s:1]="]`],
  ["Base64 for addresses with padding in an element", `<Ref>${forAddress}=</Ref>`, "<Ref>[value:s:1]=</Ref>"],
  ["Base64 with padding in a list", `{"a":"${padded}=,x"}`, `{"a":"[value:s:1]=,x"}`],
  ["Base64 with a slash after each few characters", JSON.stringify([sliced]), `["[value:s:1]"]`],
  ["Base64 with a plus", JSON.stringify([plus]), `["[value:s:1]"]`],
  ["a value between percent signs", `{"like":"%a1b2c3d4%"}`, `{"like":"%[value:s:1]%"}`],
  ["the user of an address", `{"at":"https://Zx81kQ7mP2:pw@git.example/a"}`, `{"at":"https://[value:s:1]:[redacted:param]@git.example/a"}`],
])("%s has one mark", async (_, body, kept) => {
  const { requests } = await recorded({}, [{ id: "r", body, answered: { "content-type": body.startsWith("<") ? "text/xml" : "application/json" } }]);
  expect(requests[0]?.received).toEqual({ state: "complete", text: kept } as never);
});

test("letters in no order have a mark from 16 on, also with a few digits, and joined words stay", async () => {
  const [small, both, ended] = [written("kqjwhexz", "plmoknij", "wbqx"), written("bQzXkWvJ", "rTgHyNpL"), written("kqjwhexz", "plmoknij", "wbqx7")];
  expect(await stored(JSON.stringify({ small, both, ended, words: "correcthorsebatterystaple", name: "getAuthenticationTokenProvider" }))).toBe(`{"small":"[value:s:1]","both":"[value:s:2]","ended":"[value:s:3]","words":"correcthorsebatterystaple","name":"getAuthenticationTokenProvider"}`);
});

test("Base64 for addresses whose parts look harmless has one mark, and names in parts stay", async () => {
  const [first, second] = [written("nwFnPHtO", "XJTNO-DA"), written("TqYx_potoDxm", "-KbWq-vRtLa")];
  expect(await stored(JSON.stringify({ first, second, file: "Botargo_Q3_2026_v2.pdf", language: "en-Latn-US-x-web" }))).toBe(`{"first":"[value:s:1]","second":"[value:s:2]","file":"Botargo_Q3_2026_v2.pdf","language":"en-Latn-US-x-web"}`);
});

test("a password in groups of one length has one mark, and a slug of such words stays", async () => {
  const password = written("kqjw-hexz-", "plmo-wbqx");
  expect(await stored(JSON.stringify({ note: password, slug: "make-your-home-page" }))).toBe(`{"note":"[value:s:1]","slug":"make-your-home-page"}`);
});

test("a value between percent signs has its mark in an address", async () => {
  expect(await addressOf(`${site}/coupons?code=ilike.%25a1b2c3d4%25`)).toBe(`${site}/coupons?code=ilike.%25[value:s:1]%25`);
});

test("a number in JSON stays a number", async () => {
  const body = `{"a":1.2345678e10,"b":1.2345678901e+21,"c":12345678901234567890}`;
  expect(await stored(body)).toBe(body);
});

test("a name has a mark from 16 characters with three digits on, and a name of the site stays", async () => {
  const token = "a3f1c5e7".repeat(4);
  expect(await stored(`{"address1x2y3":1,"oauth2ClientForWeb1App":2,"${token}":3}`)).toBe(`{"address1x2y3":1,"oauth2ClientForWeb1App":2,"[value:s:1]":3}`);
  const { requests } = await recorded({}, [{ id: "r", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: `option=users&field1a2b3c=x&${token}=1` }]);
  expect(requests[0]?.sent).toEqual({ state: "complete", text: "option=users&field1a2b3c=x&[value:s:1]=1" } as never);
});

test.each([
  ["small letters", "gepjetrdkvheuxlxqsorerbw"],
  ["letters and a digit", "aQzVbKwXrTnLpGhJdMs7YcFe"],
  ["Base64 for addresses", "mVmUIGoC_TskobwWmLaSTQ"],
  ["Base64 for addresses in two short parts", "Pz03tuagrOnlq_dSwgOCFMDF"],
  ["small letters in two parts of different length", "gepjetrdkvheuxlxqsorerbw_kqzvxwjhtrplgmcdbnfq"],
  ["small letters beside letters and digits", "gepjetrdkvheuxlxqsorerbw_Pz03tuagrOnl"],
])("a random name has a mark from 20 characters on: %s", async (_, name) => {
  expect(await stored(JSON.stringify([{ [name]: 1 }]))).toBe('[{"[value:s:1]":1}]');
});

test("the mark of a random value in parts covers each part, and the readable words before it stay", async () => {
  const random = "Pz03tuagrOnlq_dSwgOCFMDF";
  expect(await stored(JSON.stringify({ random, order: `order-items-US-1234-${random}` }))).toBe('{"random":"[value:s:1]","order":"order-items-US-1234-[value:s:1]"}');
});

test.each([
  ["before", (letters: string, mixed: string) => `${letters}_${mixed}`],
  ["after", (letters: string, mixed: string) => `${mixed}_${letters}`],
])("the mark of a random value covers a part of small letters %s it", async (_, join) => {
  expect(await stored(JSON.stringify([join("gepjetrdkvheuxlxqsorerbw", "Pz03tuagrOnlq_dSwgOCFMDF")]))).toBe('["[value:s:1]"]');
});

test("a short random part of a longer name has a mark, and the readable word before it stays", async () => {
  expect(await stored(JSON.stringify([{ order_JBUIz2UpjYttcy4x: 1 }]))).toBe('[{"order_[value:s:1]":1}]');
});

test.each(["allowObjectTypes", "decodeUnknownSync", "getAuthenticationTokenProvider", "Object_getPrototypeOf", "customer_shipping_address_line"])("a name of a program stays: %s", async (name) => {
  expect(await stored(JSON.stringify([{ [name]: 1 }]))).toBe(JSON.stringify([{ [name]: 1 }]));
});

test.each(["ctl00$ContentPlaceHolder1$txtName", "ctl00$cphMain$LoginView1$btnLogin", "LoginView12$btnLogin", "ctl00$MainContent$GridView123"])("a name that ASP.NET writes stays: %s", async (name) => {
  expect(await stored(JSON.stringify([{ [name]: 1, __EVENTTARGET: name }]))).toBe(JSON.stringify([{ [name]: 1, __EVENTTARGET: name }]));
  const sent = `__EVENTTARGET=${encodeURIComponent(name)}&${encodeURIComponent(name)}=x`;
  const { requests } = await recorded({}, [{ id: "r", url: `${site}/?next=${encodeURIComponent(encodeURIComponent(name))}`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent }]);
  expect([requests[0]?.sent, requests[0]?.address]).toEqual([{ state: "complete", text: sent }, `${site}/?next=${encodeURIComponent(encodeURIComponent(name))}`] as never);
});

test("a code in words has its mark", async () => {
  expect(await stored(JSON.stringify({ label: "BlueHorseTable42", next: "see BlueHorseTable42" }))).toBe(`{"label":"[value:s:1]","next":"see [value:s:1]"}`);
});

test.each(["BlueHorseTable42$", "$BlueHorseTable42", "BlueHorseTable42$1", "9$BlueHorseTable42"])("a code in words beside a lone sign has its mark: %s", async (code) => {
  expect(await stored(JSON.stringify({ label: code }))).toBe(`{"label":"${code.replace("BlueHorseTable42", "[value:s:1]")}"}`);
});

test("random letters in the form of a word of ASP.NET have their mark", async () => {
  const code = written("QzxKwvBnp", "XrtZkqWvm12");
  expect(await stored(JSON.stringify([{ [`ctl00$${code}$txtName`]: 1 }]))).toBe('[{"ctl00$[value:s:1]$txtName":1}]');
});

test.each(["ContentPlHolder1", "ContentPlaceHolder1234", "ContentPlace1Holder"])("a word with too short parts, too many digits or digits inside has its mark: %s", async (part) => {
  expect(await stored(JSON.stringify([{ [`ctl00$${part}$txtName`]: 1 }]))).toBe('[{"ctl00$[value:s:1]$txtName":1}]');
});

test("a value in a path has its mark also when the path is a name", async () => {
  expect(await stored(`{"12gm4k6/getItem/WyI1MTA3MjYzMyJd":526}`)).toBe(`{"12gm4k6/getItem/[value:s:1]":526}`);
});

test("the place of the next part of a list has the mark of a value, not of a credential", async () => {
  expect(await stored(JSON.stringify({ nextPageToken: written("Zx81kQ7m", "P2Lw9sTd"), csrfToken: written("Rt4Vw8Zb", "1Nc5Dq2K") }))).toBe(`{"nextPageToken":"[value:s:2]","csrfToken":"[redacted:known:s:1]"}`);
});

test("a UUID is one value, also beside another one", async () => {
  const id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  expect(await stored(JSON.stringify([id, `file_${id}`, `Zx81kQ7mP2-${id}-a1b2c3d4e5`]))).toBe(`["[value:s:1]","file_[value:s:1]","[value:s:2]-[value:s:1]-[value:s:3]"]`);
});

test("a value has its number in each action of a session, and another session has another name", async () => {
  const [listed, opened] = ["c0ffee1234567890", "deadbeef87654321"];
  const marks = makeMarks();
  const list = await stored(JSON.stringify([{ id: listed }, { id: opened }]), marks);
  const [, name] = /\[value:([a-z]+):2\]/u.exec(list ?? "") ?? [];
  expect(list).toBe(`[{"id":"[value:${name}:1]"},{"id":"[value:${name}:2]"}]`);
  const { requests } = await recorded({ marks }, [{ id: "r", url: `${site}/open/${opened}` }]);
  expect(String(requests[0]?.address)).toBe(`${site}/open/[value:${name}:2]`);
  expect(await stored(JSON.stringify({ id: listed }), makeMarks())).not.toContain(`[value:${name}:`);
});

const lettered = written("AFwLyWeTQb", "vnYZrKqDx");

test("a value under a name of a credential has one number where a page issues it and where a request uses it", async () => {
  const { requests } = await recorded({}, [
    { id: "a", answered: { "content-type": "text/html" }, body: `<script>window.data = {"SNlM0e":"${lettered}"}</script>` },
    { id: "b", method: "POST", headers: json, sent: `{"at":"${lettered}"}` },
  ]);
  expect(JSON.stringify(requests[0]?.received)).toContain("[redacted:known:s:1]");
  expect(JSON.stringify(requests[1]?.sent)).toContain("[redacted:known:s:1]");
});

test("a short value of an answer header whose name says nothing has the mark of a value", async () => {
  const { requests } = await recorded({}, [{ id: "r", answered: { "content-type": "application/json", "x-served-by": "fra1x9q2w7" }, body: `{"node":"fra1x9q2w7"}` }]);
  expect(requests[0]?.received).toEqual({ state: "complete", text: `{"node":"[value:s:1]"}` } as never);
});

test("a credential in a header that is kept has its number once", async () => {
  const { requests } = await recorded({}, [{ id: "r", answered: { location: `${site}/next?access_token=${written("qmwneb", "rvtcyx")}` } }]);
  expect(JSON.stringify(requests[0]?.headers)).toContain("access_token=[redacted:param:s:1]");
});

test("above the bound and after the end of the session a value has a mark without a number", async () => {
  const marks = makeMarks("s", 1);
  expect(await stored(`["c0ffee1234567890","deadbeef87654321","c0ffee1234567890"]`, marks)).toBe(`["[value:s:1]","[value:s]","[value:s:1]"]`);
  marks.clear();
  expect(await stored(`["c0ffee1234567890"]`, marks)).toBe(`["[value:s]"]`);
});

const hash = "ecf4edb4".repeat(8);
const queryId = written("V7H0Ap3-Hh2", "FyS75OCDO3Q");
const buildId = written("p7Xk2Qm9Rt4", "Vw8Zb1Nc5D");
const extensions = `{"persistedQuery":{"version":1,"sha256Hash":"${hash}"}}`;

const released: ReadonlyArray<readonly [string, Omit<Exchange, "id">, string]> = [
  ["a persisted query of Apollo in an address", { url: `${site}/graphql?extensions=${encodeURIComponent(extensions)}` }, hash],
  ["a persisted query of Apollo in JSON", { method: "POST", headers: json, sent: `{"extensions":${extensions}}` }, hash],
  ["a query of X", { method: "POST", headers: json, sent: JSON.stringify({ queryId }) }, queryId],
  ["a query of X in an address", { url: `${site}/graphql?queryId=${queryId}&a=1` }, queryId],
  ["an action of Next.js", { headers: { "next-action": hash.slice(0, 42) } }, hash.slice(0, 42)],
  ["a build of Next.js in an address", { url: `${site}/_next/data/${buildId}/en.json` }, buildId],
  ["a build of Next.js in a page", { answered: { "content-type": "text/html" }, body: `<script id="__NEXT_DATA__">${JSON.stringify({ buildId })}</script>` }, buildId],
];

test.each(released)("%s stays, and is masked when it is a credential", async (_, exchange, value) => {
  expect(JSON.stringify((await recorded({}, [{ id: "r", ...exchange }])).requests)).toContain(value);
  expect(JSON.stringify((await recorded({ holds: [value] }, [{ id: "r", ...exchange }])).requests)).not.toContain(value);
});

test("the same value has a mark in another place", async () => {
  expect(await addressOf(`${site}/files/${hash}`)).toBe(`${site}/files/[value:s:1]`);
});

test("a cookie with the address of the page leaves the words of the address as they are", async () => {
  const at = `${site}/product/sony-wh1000xm5/`;
  const { requests } = await recorded({}, [{ id: "r", url: at, headers: { Cookie: `sbjs_session=${encodeURIComponent(`pgs=3|||cpg=${at}`)}` }, answered: { "content-type": "text/html" }, body: `<link rel="canonical" href="${at}">` }]);
  const shown = `${site}/product/sony-[value:s:1]/`;
  expect([String(requests[0]?.address), requests[0]?.received]).toEqual([shown, { state: "complete", text: `<link rel="canonical" href="${shown}">` } as never]);
});

test("the template of a path has the same place for each value", async () => {
  const paths = await Promise.all(["c0ffee12z4567890", "deadbeef87654321"].map(async (id) => (await recorded({}, [{ id: "r", url: `${site}/items/${id}/open?ref=${id}` }])).receipt.candidates[0]?.path));
  expect(paths).toEqual(["/items/:id/open?ref", "/items/:id/open?ref"]);
});

describe("the argument of a remote function of SvelteKit", () => {
  const encoded = (value: string) => Buffer.from(value).toString("base64url");
  const recordedWith = async (argument: string, scope: Parameters<typeof recorded>[0] = {}, query = (payload: string) => `payload=${payload}`) => {
    const payload = encoded(argument);
    const { requests } = await recorded(scope, [{ id: "r", url: `${site}/_app/remote/12gm4k6/getItem?${query(payload)}`, body: JSON.stringify({ type: "result", data: `[1,{"12gm4k6/getItem/${payload}":2}]` }) }]);
    return { payload, address: String(requests[0]?.address), received: JSON.stringify(requests[0]?.received) };
  };

  test("stays in the address and in the name of its answer", async () => {
    for (const argument of ['["51072633"]', '[{"page":1,"sort":2},3,"newest first"]', '[["a"],"ü?>"]']) {
      const { payload, address, received } = await recordedWith(argument);
      expect(address).toBe(`${site}/_app/remote/12gm4k6/getItem?payload=${payload}`);
      expect(received).toContain(`12gm4k6/getItem/${payload}`);
    }
  });

  test.each([
    ["a name of a password", '[{"password":1},"hunter2"]', {}],
    ["a name of a password one level deeper", '[{"user":1},{"name":2,"password":3},"Ann","hunter2"]', {}],
    ["a name of a credential", '[{"search":1,"resumeToken":2},"red","hunter"]', {}],
    ["a name of a credential in JSON inside a text", '["{\\"resumeToken\\":\\"hunter\\"}"]', {}],
    ["a marker of a protected message", '[{"viewOnce":1,"id":2},true,7]', {}],
    ["a state of a protected message", '[{"contentState":1,"id":2},"view_once",7]', {}],
    ["a value that has a mark", '["c0ffee1234567890"]', {}],
    ["Base64 inside", `["${encoded('["51072633"]')}"]`, {}],
    ["a learnt credential", '["correct horse battery"]', { holds: ["correct horse battery"] }],
    ["a learnt credential that JSON writes in another way", '["correct \\"horse\\" battery"]', { holds: ['correct "horse" battery'] }],
    ["a typed text", '[{"query":1},"red shoes"]', { typed: ["red shoes"] }],
    ["the beginning of a typed text", '[{"query":1},"red sh"]', { typed: ["red shoes"] }],
    ["a text that is not JSON", "page 51072633 of all", {}],
  ])("has a mark with %s", async (_, argument, scope) => {
    const { payload, address, received } = await recordedWith(argument, scope);
    expect(address).toMatch(/payload=\[[^\]]+\]$/u);
    expect(received).not.toContain(payload);
  });

  test.each([
    ["under another name", (payload: string) => `state=${payload}`],
    ["beside the argument", (payload: string) => `payload=${payload}&state=${payload}`],
    ["with bytes that are no text", () => `payload=${Buffer.from('["\xff1234567"]', "latin1").toString("base64url")}`],
    ["with bits that no encoder writes", () => `payload=${encoded('["510726331"]').replace(/.$/u, (last) => String.fromCharCode(last.charCodeAt(0) + 1))}`],
  ])("has a mark %s", async (_, query) => {
    const { address } = await recordedWith('["51072633"]', {}, query);
    expect(address).toMatch(/=[^&]*\[value:s:\d\]$/u);
  });

  test("has a mark also without a digit in its Base64, in the address, the answer and the body of a command", async () => {
    const payload = encoded('["red"]');
    expect(payload).not.toMatch(/\d/u);
    const { requests } = await recorded({ typed: ["red"] }, [
      { id: "query", url: `${site}/_app/remote/12gm4k6/getItem?payload=${payload}&payload=${payload}`, body: JSON.stringify({ type: "result", data: `[1,{"12gm4k6/getItem/${payload}":2}]` }) },
      { id: "command", method: "POST", url: `${site}/_app/remote/12gm4k6/addItem`, headers: json, sent: JSON.stringify({ payload, refreshes: [`12gm4k6/getItem/${payload}`] }), body: "{}" },
    ]);
    expect(String(requests[0]?.address)).toBe(`${site}/_app/remote/12gm4k6/getItem?payload=[value:s:1]&payload=[value:s:1]`);
    expect(JSON.stringify(requests)).not.toContain(payload);
  });

  test("has a mark in a batch and in the path of a page that was built before", async () => {
    const [red, blue] = [encoded('["red"]'), encoded('["blue"]')];
    const { requests } = await recorded({ typed: ["red"] }, [
      { id: "batch", method: "POST", url: `${site}/_app/remote/12gm4k6/getItem`, headers: json, sent: JSON.stringify({ payloads: [red, blue], page: "kept" }), body: "{}" },
      { id: "built", url: `${site}/_app/remote/12gm4k6/getItem/${red}?page=kept` },
      { id: "none", url: `${site}/_app/remote/12gm4k6/getItem` },
    ]);
    expect(requests[0]?.sent).toEqual({ state: "complete", text: '{"payloads":["[value:s:1]","[value:s:2]"],"page":"kept"}' } as never);
    expect(requests.slice(1).map(({ address }) => String(address))).toEqual([`${site}/_app/remote/12gm4k6/getItem/[value:s:1]?page=kept`, `${site}/_app/remote/12gm4k6/getItem`]);
  });

  test("has a mark at another address and in the answer of another request", async () => {
    const payload = encoded('["51072633"]');
    expect(await addressOf(`${site}/api/12gm4k6/getItem?payload=${payload}`)).toBe(`${site}/api/12gm4k6/getItem?payload=[value:s:1]`);
    expect(await stored(`{"12gm4k6/getItem/${payload}":2}`)).toBe(`{"12gm4k6/getItem/[value:s:1]":2}`);
  });
});
