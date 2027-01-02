import { describe, expect, test } from "bun:test";
import { type Exchange, mixed, recorded, type Setup, site, slashed, tab, written as joined } from "../test/feed.ts";

const form = { "content-type": "application/x-www-form-urlencoded" };
const json = { "content-type": "application/json" };
const page = { "content-type": "text/html; charset=utf-8" };
const events = { "content-type": "text/event-stream" };
const lines = { "content-type": "application/x-ndjson" };
const plain = { "content-type": "text/plain" };

type Step = Parameters<typeof recorded>[1][number];

type Kind = "address" | "json" | "page" | "text";

interface Place {
  readonly kind: Kind;
  readonly holding: (written: string) => Omit<Exchange, "id">;
}

const places: Readonly<Record<string, Place>> = {
  "a parameter": { kind: "address", holding: (written) => ({ url: `${site}/find?q=${written}&page=kept` }) },
  "a path": { kind: "address", holding: (written) => ({ url: `${site}/find/${written}?page=kept` }) },
  "a part after the #": { kind: "address", holding: (written) => ({ url: `${site}/app#/find?q=${written}&page=kept` }) },
  "a form": { kind: "address", holding: (written) => ({ method: "POST", headers: form, sent: `q=${written}&page=kept` }) },
  "a form sent as text": { kind: "address", holding: (written) => ({ method: "POST", headers: plain, sent: `q=${written}&page=kept` }) },
  "a location": { kind: "address", holding: (written) => ({ status: 302, answered: { location: `${site}/find?q=${written}&page=kept` } }) },
  "a link header": { kind: "address", holding: (written) => ({ answered: { link: `<${site}/find?q=${written}&page=kept>; rel="next"` } }) },
  "a refresh header": { kind: "address", holding: (written) => ({ answered: { refresh: `0; url='/find?q=${written}&page=kept'` } }) },
  "JSON that is sent": { kind: "json", holding: (written) => ({ method: "POST", headers: json, sent: `{"q":"${written}","page":"kept"}` }) },
  "JSON in a text of JSON": { kind: "json", holding: (written) => ({ method: "POST", headers: json, sent: JSON.stringify({ variables: `{"q":"${written}","page":"kept"}` }) }) },
  "JSON in a form": { kind: "json", holding: (written) => ({ method: "POST", headers: form, sent: `variables=${encodeURIComponent(`{"q":"${written}","page":"kept"}`)}` }) },
  "JSON of an answer": { kind: "json", holding: (written) => ({ answered: json, body: `{"items":[{"q":"${written}"}],"page":"kept"}` }) },
  "JSON behind a guard": { kind: "json", holding: (written) => ({ answered: json, body: `)]}'\n{"q":"${written}","page":"kept"}` }) },
  "an event stream": { kind: "json", holding: (written) => ({ answered: events, body: `event: hit\ndata: {"q":"${written}","page":"kept"}\n\n` }) },
  "lines of JSON": { kind: "json", holding: (written) => ({ answered: lines, body: `{"page":"kept"}\n{"q":"${written}"}\n` }) },
  "a script of a page": { kind: "json", holding: (written) => ({ answered: page, body: `<script>window.state = {"q":"${written}","page":"kept"}</script>` }) },
  "an attribute of a page": { kind: "page", holding: (written) => ({ answered: page, body: `<input name="q" value="${written}"><b>kept</b>` }) },
  "a link of a page": { kind: "page", holding: (written) => ({ answered: page, body: `<a href="/find?q=${written}&amp;page=kept">next</a>` }) },
  "the text of a page": { kind: "page", holding: (written) => ({ answered: page, body: `<p>${written}</p><b>kept</b>` }) },
  "a plain text": { kind: "text", holding: (written) => ({ answered: plain, body: `kept\n${written}\n` }) },
};

interface Spelling {
  readonly write: (value: string) => string;
  readonly kinds: ReadonlyArray<Kind>;
}

const everywhere: ReadonlyArray<Kind> = ["address", "json", "page", "text"];
const encoded = encodeURIComponent;
const each = (value: string, write: (code: number) => string) => value.replace(/[^\w ]|^./gu, (character) => write(character.codePointAt(0) ?? 0));

const spellings: Readonly<Record<string, Spelling>> = {
  "as it is": { write: (value) => value, kinds: everywhere },
  "URL-encoded": { write: encoded, kinds: everywhere },
  "URL-encoded in small letters": { write: (value) => encoded(value).replace(/%[\dA-F]{2}/gu, (code) => code.toLowerCase()), kinds: everywhere },
  "URL-encoded with +": { write: (value) => encoded(value).replaceAll("%20", "+"), kinds: everywhere },
  "URL-encoded twice": { write: (value) => encoded(encoded(value)), kinds: everywhere },
  "URL-encoded three times": { write: (value) => encoded(encoded(encoded(value))), kinds: everywhere },
  "in an address in an address": { write: (value) => encoded(`https://one.example/in?next=${encoded(`https://two.example/?q=${encoded(value)}`)}`), kinds: everywhere },
  "with escapes of JSON": { write: (value) => each(value, (code) => `\\u${code.toString(16).padStart(4, "0")}`), kinds: ["json"] },
  "with the slash of PHP": { write: (value) => value.replaceAll("/", "\\/"), kinds: ["json"] },
  "with entities": { write: (value) => each(value, (code) => `&#x${code.toString(16)};`), kinds: ["page"] },
  "with numbers as entities": { write: (value) => each(value, (code) => `&#${code};`), kinds: ["page"] },
};

const pairs: Readonly<Record<string, Spelling>> = {
  "in a pair in Base64": { write: (value) => Buffer.from(`ann:${value}`).toString("base64"), kinds: everywhere },
  "in Base64 for addresses": { write: (value) => Buffer.from(JSON.stringify({ v: value })).toString("base64url"), kinds: everywhere },
};

const unwritten = (text: string) =>
  text
    .replace(/\\u([\da-f]{4})/giu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\(["\\/])/gu, "$1")
    .replace(/&#x([\da-f]+);/giu, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)))
    .replaceAll("&amp;", "&")
    .replace(/(?:%[\da-f]{2})+/giu, (code) => {
      try {
        return decodeURIComponent(code);
      } catch {
        return code;
      }
    });

const windowed = 7;

const holds = (stored: string, values: ReadonlyArray<string>) => {
  const readings = [stored.replace(/\[(?:redacted|value|typed|protected)[a-z\d:]*\]/gu, "\n")];
  for (let level = 0; level < 8; level += 1) {
    const next = unwritten(readings.at(-1) ?? "");
    if (next === readings.at(-1)) break;
    readings.push(next);
  }
  const runs = readings.flatMap((text) => text.match(/[\w+/-]{8,}/gu) ?? []).flatMap((run) => [0, 1, 2, 3].map((from) => Buffer.from(run.slice(from), "base64").toString()));
  const parts = values.flatMap((value) => (value.length <= windowed ? [value] : Array.from({ length: value.length - windowed + 1 }, (_, from) => value.slice(from, from + windowed))));
  return [...readings, ...readings.map((text) => text.replaceAll("+", " ")), ...runs].some((text) => parts.some((part) => text.includes(part)));
};

const combinations = (values: Readonly<Record<string, Spelling>>, value: string): ReadonlyArray<Exchange> =>
  Object.entries(places).flatMap(([place, { kind, holding }]) =>
    Object.entries(values).flatMap(([spelling, { write, kinds }]) => {
      const written = write(value);
      return kinds.includes(kind) && !(place === "a form" && /\s/u.test(written)) ? [{ id: `${place}, ${spelling}`, ...holding(written) }] : [];
    }),
  );

const faultsOf = async (setup: Setup, steps: ReadonlyArray<Exchange>, others: ReadonlyArray<Step>, values: ReadonlyArray<string>) => {
  const { requests, receipt } = await recorded(setup, [...steps, ...others]);
  const stored = steps.map(({ id }, index) => [id, JSON.stringify([requests[index], receipt.candidates[index]])] as const);
  return {
    held: [...stored.filter(([, text]) => holds(text, values)).map(([id]) => id), ...(holds(JSON.stringify(requests.slice(steps.length)), values) ? ["where it is learnt"] : [])],
    lost: stored.filter(([, text]) => !text.includes("kept")).map(([id]) => id),
  };
};

const event = (name: string, params: object): Step => ({ method: `Network.${name}`, params: { requestId: "learnt", ...params }, sessionId: tab.session });
const learnt = (exchange: Omit<Exchange, "id">): Step => ({ id: "learnt", ...exchange });

const sources: Readonly<Record<string, (value: string) => Step>> = {
  "a header of a sign-in": (value) => learnt({ headers: { authorization: `Bearer ${value}` } }),
  "a header with parameters": (value) => learnt({ headers: { authorization: `Media Client="web", Token="${value}"` } }),
  "a header with a name of the site": (value) => learnt({ headers: { "x-handle": value } }),
  "a cookie of a request": (value) => event("requestWillBeSentExtraInfo", { headers: { Cookie: `theme=dark; sid=${value}` } }),
  "a cookie with URL encoding": (value) => event("requestWillBeSentExtraInfo", { headers: { Cookie: `state=${encoded(JSON.stringify({ access: value }))}` } }),
  "a cookie of an answer": (value) => event("responseReceivedExtraInfo", { headers: { "set-cookie": `theme=dark; Path=/\nsid=${value}; Path=/; HttpOnly` } }),
  "a header of an answer": (value) => learnt({ answered: { ...json, "x-auth-token": value } }),
  "a header of a redirect": (value) => learnt({ redirects: { status: 302, headers: { "x-session": value } } }),
  "a parameter of an address": (value) => learnt({ url: `${site}/me?access_token=${encoded(value)}` }),
  "an address in an address": (value) => learnt({ url: `${site}/sso?next=${encoded(`https://two.example/?access_token=${encoded(value)}`)}` }),
  "a field of a form": (value) => learnt({ method: "POST", headers: form, sent: `csrf_token=${encoded(value)}&a=1` }),
  "a field of JSON": (value) => learnt({ method: "POST", headers: json, sent: JSON.stringify({ deep: { refresh_token: value } }) }),
  "a header in JSON": (value) => learnt({ method: "POST", headers: json, sent: JSON.stringify([{ headers: { Authorization: `Bearer ${value}` } }]) }),
  "a name and a value in JSON": (value) => learnt({ method: "POST", headers: json, sent: JSON.stringify([{ name: "Authorization", value: `Bearer ${value}` }]) }),
  "JSON in a text of JSON": (value) => learnt({ method: "POST", headers: json, sent: JSON.stringify({ variables: JSON.stringify({ access_token: value }) }) }),
  "JSON of an answer": (value) => learnt({ body: JSON.stringify({ access_token: value }) }),
  "JSON of PHP": (value) => learnt({ body: JSON.stringify({ access_token: value }).replaceAll("/", "\\/") }),
  "an event stream": (value) => learnt({ answered: events, body: `data: ${JSON.stringify({ access_token: value })}\n\n` }),
  "lines of JSON": (value) => learnt({ answered: lines, body: `{"a":1}\n${JSON.stringify({ access_token: value })}\n` }),
  "a field of a page": (value) => learnt({ answered: page, body: `<input type="hidden" name="csrf_token" value="${each(value, (code) => `&#x${code.toString(16)};`)}">` }),
  "a field of a page without quotes": (value) => learnt({ answered: page, body: `<input type=hidden name=csrf_token value=${value.replaceAll("=", "&#61;")}>` }),
  "an element of XML": (value) => learnt({ answered: { "content-type": "text/xml" }, body: `<r:Answer xmlns:r="urn:r"><r:SessionToken>${value}</r:SessionToken></r:Answer>` }),
  "a text of XML": (value) => learnt({ answered: { "content-type": "text/xml" }, body: `<Answer><SecretAccessKey><![CDATA[${value}]]></SecretAccessKey></Answer>` }),
  "a meta element of a page": (value) => learnt({ answered: page, body: `<meta name="csrf-token" content="${value}">` }),
  "a script of a page": (value) => learnt({ answered: page, body: `<script>window.state = ${JSON.stringify({ csrfToken: value }).replaceAll("/", "\\/")};</script><script>x = {}</script>` }),
  "the address of a socket": (value) => event("webSocketCreated", { url: `wss://shop.example/live?access_token=${encoded(value)}` }),
  "a header of a socket": (value) => event("webSocketWillSendHandshakeRequest", { request: { headers: { Cookie: `sid=${value}` } } }),
  "a message to a socket": (value) => event("webSocketFrameSent", { response: { opcode: 1, payloadData: JSON.stringify({ type: "hello", token: value }) } }),
};

describe("a credential is in no place and no spelling, when it is learnt from", () => {
  const credentials = [mixed, `${slashed}==`];

  test.each(Object.entries(sources))("%s", async (_, source) => {
    for (const value of credentials) expect(await faultsOf({}, combinations({ ...spellings, ...pairs }, value), [source(value)], [value])).toEqual({ held: [], lost: [] });
  });
});

describe("a credential is in no place and no spelling, when it has the name of", () => {
  const names = {
    "Rails": "authenticity_token",
    "ASP.NET": "__RequestVerificationToken",
    "Symfony": "profile[_token]",
    "Laravel": "_token",
    "Django": "csrfmiddlewaretoken",
    "WordPress": "_wpnonce",
    "Java servlets": "jsessionid",
    "PHP": "PHPSESSID",
    "Auth.js": "sessionToken",
    "Firebase": "idToken",
    "an assertion of OAuth": "client_assertion",
    "a verifier of OAuth": "code_verifier",
    "a signature of OAuth 1": "oauth_signature",
    "a signed address of Amazon S3": "X-Amz-Signature",
    "a signed address of Google Cloud Storage": "X-Goog-Signature",
    "a signed address of Azure Storage": "sig",
    "Facebook": "fb_dtsg",
    "Moodle": "sesskey",
    "WooCommerce": "woocommerce-login-nonce",
    "MyBB": "my_post_key",
    "Magento": "form_key",
    "Reddit, in a form": "uh",
    "Reddit, in an answer": "modhash",
    "Google": "SNlM0e",
    "Proxmox and CAS": "ticket",
    "SharePoint": "FormDigestValue",
    "a sign-in of Microsoft": "PPFT",
    "a sign-in of Okta": "stateHandle",
    "a sign-in of Entra": "continuation_token",
  };
  const value = mixed;
  const ways: ReadonlyArray<(name: string, held: string) => Step> = [
    (name, held) => learnt({ method: "POST", headers: form, sent: `${encoded(name)}=${held}&a=1` }),
    (name, held) => learnt({ url: `${site}/me?a=1&${encoded(name)}=${held}` }),
    (name, held) => learnt({ method: "POST", headers: json, sent: JSON.stringify({ [name]: held }) }),
    (name, held) => learnt({ body: JSON.stringify({ data: { [name]: held } }) }),
    (name, held) => learnt({ answered: page, body: `<form><input type="hidden" name="${name}" value="${held}"></form>` }),
  ];

  test.each(Object.entries(names))("%s: %s", async (_, name) => {
    const steps = combinations({ "as it is": spellings["as it is"], ...pairs } as typeof spellings, value);
    for (const way of ways) expect(await faultsOf({}, steps, [way(name, value)], [value])).toEqual({ held: [], lost: [] });
  });

  test.each(Object.entries(names))("%s, also when it is short and has letters alone: %s", async (_, name) => {
    for (const way of ways) expect((await recorded({}, [way(name, "WqcUgZpabc")])).requests.map((request) => JSON.stringify(request).includes("WqcUgZpabc"))).toEqual([false]);
  });
});

describe("a password is not where a site has it under", () => {
  const names = {
    "WordPress, for a sign-in": "pwd",
    "WordPress, for a new password": "pass1",
    "Hacker News": "pw",
    "Drupal": "pass",
    "Django": "password1",
    "Keycloak, for a new password": "password-new",
    "Keycloak, for its repetition": "password-confirm",
    "Devise": "user[password_confirmation]",
    "SOAP": "Password",
  };

  test.each(Object.entries(names))("%s: %s", async (_, name) => {
    for (const value of ["hunter2", "correct horse", "sunshine", "7"]) {
      const { requests } = await recorded({}, [
        { id: "a", method: "POST", headers: form, sent: new URLSearchParams({ user: "ann", [name]: value, next: "kept" }).toString() },
        { id: "b", method: "POST", headers: json, sent: JSON.stringify({ user: "ann", [name]: value, next: "kept" }) },
        { id: "c", method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, sent: `--x\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n--x\r\nContent-Disposition: form-data; name="next"\r\n\r\nkept\r\n--x--` },
        { id: "d", answered: page, body: `<input name="${name}" value="${value}"><b>kept</b>` },
        ...(/^\w+$/u.test(name) ? [{ id: "e", answered: { "content-type": "text/xml" }, body: `<o:${name} Type="text">${value}</o:${name}><o:next>kept</o:next>` }] : []),
      ]);
      const stored = requests.map(({ sent, received }) => JSON.stringify([sent, received]));
      expect(stored.map((text) => ["hunter2", "correct", "sunshine", '"7"', "=7", ">7<"].some((part) => text.includes(part)))).toEqual(stored.map(() => false));
      expect(stored.map((text) => text.includes("kept"))).toEqual(stored.map(() => true));
    }
  });
});

describe("a value that mixes letters and digits is in no place and no spelling, without a name that says so", () => {
  const values = { "a long one": mixed, "a short one": "a1b2c3d4e5", "a UUID": "3f2504e0-4f89-41d3-9a0c-0305e82c3301", "one with - and _": "dQw4-w9W_gXcQ7", "one in groups": "a1b2-c3d4-e5f6" };

  test.each(Object.entries(values))("%s", async (_, value) => {
    const steps = combinations({ ...spellings, ...pairs }, value);
    expect(await faultsOf({}, steps, [], [value])).toEqual({ held: [], lost: [] });
  });

  test.each(Object.entries(values))("%s has one number in each place and each spelling", async (_, value) => {
    const steps = combinations(spellings, value);
    const { requests } = await recorded({}, steps);
    expect(steps.filter((_step, index) => !JSON.stringify(requests[index]).includes("[value:s:1]")).map(({ id }) => id)).toEqual([]);
  });

  test("a link that resets a password, and the address of a bot", async () => {
    const [number, secret] = ["123456", joined("AAQx7RmLtV2kWbN", "9sYcDf4HjPzE8uGi", "3oTa")];
    const { requests } = await recorded({}, [
      { id: "a", url: `${site}/accounts/reset/MQ/bk3f7c-${"5f2b8c1e".repeat(4)}/` },
      { id: "b", url: `https://api.telegram.example/bot${number}:${secret}/getMe` },
    ]);
    expect(requests.map(({ address }) => String(address))).toEqual([`${site}/accounts/reset/MQ/[value:s:1]/`, "https://api.telegram.example/[value:s:2]:[value:s:3]/getMe"]);
  });
});

describe("text that the person types is in no place and no spelling", () => {
  const texts: Readonly<Record<string, string>> = { "a search": "red shoes / size 42", "a word": "Grüße", "a mail address": "ann+boat@mail.invalid", "a code": "482913" };

  test.each(Object.entries(texts))("%s", async (_, value) => {
    expect(await faultsOf({ typed: [value] }, combinations(spellings, value), [], [value])).toEqual({ held: [], lost: [] });
  });

  test("the beginning of it", async () => {
    const value = "red shoes / size 42";
    for (const length of [3, 6, 12]) expect(await faultsOf({ typed: [value] }, combinations(spellings, value.slice(0, length).trim()), [], [value.slice(0, length).trim()])).toEqual({ held: [], lost: [] });
  });

  test("in turns", async () => {
    expect(await faultsOf({ typed: ["red ", "shoes", " / size 42"] }, combinations(spellings, "red shoes / size 42"), [], ["shoes"])).toEqual({ held: [], lost: [] });
  });

  test("over several lines", async () => {
    const value = "Dear Ann,\nthe code is 4711\nsee you";
    const breaks: Readonly<Record<string, Spelling>> = {
      "in a form": { write: (text) => encoded(text.replaceAll("\n", "\r\n")).replaceAll("%20", "+"), kinds: ["address"] },
      "URL-encoded": { write: encoded, kinds: ["address"] },
      "in JSON": { write: (text) => text.replaceAll("\n", "\\n"), kinds: ["json"] },
      "in JSON of a form": { write: (text) => text.replaceAll("\n", "\\r\\n"), kinds: ["json"] },
      "in elements": { write: (text) => text.replaceAll("\n", "</p><p>"), kinds: ["page"] },
      "with line breaks of a page": { write: (text) => text.replaceAll("\n", "<br>"), kinds: ["page"] },
      "in elements in JSON": { write: (text) => `<div>${text.replaceAll("\n", "</div><div>")}</div>`, kinds: ["json"] },
      "as it is": { write: (text) => text, kinds: ["page", "text"] },
    };
    expect(await faultsOf({ typed: [value] }, combinations(breaks, value), [], ["Dear Ann", "the code is", "see you"])).toEqual({ held: [], lost: [] });
  });
});

const framed = (written: string) => `;0x${Buffer.byteLength(written).toString(16).padStart(8, "0")};${written}`;

describe("JSON that has its values apart from their names", () => {
  const text = "meet me at the pier";
  const parts = (name: string, held: string, value: string) => [`[{"_1":2},"root",["P",5],"${held}","${name}"]\n`, `P5:[{"_3":6,"_4":7},${JSON.stringify(text)},${value}]\n`] as const;
  const written = (name: string, held: string, value: string): Readonly<Record<string, Omit<Exchange, "id">>> => {
    const devalue = `[{"messages":1},[2],{"id":3,"${held}":4,"${name}":5},7,${JSON.stringify(text)},${value}]`;
    const turbo = `[{"_1":2},"root",{"_3":4},"messages",[5],{"_6":7,"_8":9},"${held}",${JSON.stringify(text)},"${name}",${value}]`;
    const seroval = value === "true" ? `{"t":2,"s":2}` : `{"t":${value.startsWith('"') ? 1 : 0},"s":${value}}`;
    const fields = `{"k":["${held}","${name}"],"v":[{"t":1,"s":${JSON.stringify(text)}},${seroval}]}`;
    const map = `{"k":[{"t":1,"s":"${held}"},{"t":1,"s":"${name}"}],"v":[{"t":1,"s":${JSON.stringify(text)}},${seroval}]}`;
    const solid = framed(`{"t":9,"i":0,"a":[{"t":10,"i":1,"p":${fields},"o":0}],"o":0}`);
    return {
      "SolidStart": { method: "POST", headers: plain, sent: solid },
      "SolidStart, in parts": { answered: plain, body: `${framed(`{"t":10,"i":0,"p":{"k":["later"],"v":[{"t":22,"i":1,"s":2}]},"o":0}`)}${framed(`{"t":23,"i":2,"a":[{"t":26,"i":4,"s":2},{"t":10,"i":3,"p":${fields},"o":0}]}`)}` },
      "SolidStart, a map": { method: "POST", headers: plain, sent: framed(`{"t":9,"i":0,"a":[{"t":8,"i":1,"e":${map},"f":{"t":26,"i":2,"s":0},"o":0}],"o":0}`) },
      "TanStack Start": { method: "POST", headers: { "content-type": "application/json" }, sent: `{"t":{"t":10,"i":0,"p":{"k":["data"],"v":[{"t":10,"i":1,"p":{"k":["${held}","${name}"],"v":[{"t":1,"s":${JSON.stringify(text)}},${seroval}]},"o":0}]},"o":0},"f":63,"m":[]}` },
      "SvelteKit, a map": { body: `[["Map",1,2,3,4],"${held}",${JSON.stringify(text)},"${name}",${value}]` },
      "SvelteKit, an object without a prototype": { body: `[["null","${held}",1,"${name}",2],${JSON.stringify(text)},${value}]` },
      "SvelteKit": { body: `{"type":"data","nodes":[null,{"type":"data","data":${devalue},"uses":{}}]}\n` },
      "SvelteKit, in parts": { answered: { "content-type": "text/sveltekit-data" }, body: `{"type":"data","nodes":[]}\n{"type":"chunk","id":1,"data":${devalue}}\n` },
      "Nuxt": { answered: page, body: `<b>x</b><script type="application/json" id="__NUXT_DATA__">${devalue}</script>` },
      "Nuxt, in capital letters": { answered: page, body: `<SCRIPT TYPE="application/json">${devalue}</SCRIPT><b>x</b>` },
      "React Router": { answered: { "content-type": "text/x-script; charset=utf-8" }, body: `${turbo}\n` },
      "React Router, in parts": { answered: { "content-type": "text/x-script" }, body: parts(name, held, value).join("") },
      "React Router, in a page": { answered: page, body: `<script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(turbo)});</script>` },
      "React Router, in parts of a page": { answered: page, body: parts(name, held, value).map((part) => `<script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(part)});</script>`).join("<b>x</b>") },
    };
  };

  test.each([
    ["a marker of a protected message", "viewOnce", "text", "true"],
    ["a name of a password", "password", "note", '"hunter2"'],
    ["a text that expires", "expiresAt", "text", "1790000000"],
  ])("stays out as a whole with %s", async (_, name, held, value) => {
    const steps = Object.entries(written(name, held, value)).map(([id, exchange]) => ({ id, ...exchange }));
    expect((await recorded({}, steps)).requests.map(({ sent, received }) => (sent.state === "absent" ? received : sent))).toEqual(steps.map(() => ({ state: "complete", text: "[protected]" }) as never));
  });

  test("stays out of the address of a server function", async () => {
    const password = ["hunter", "2"].join("");
    const fields = `{"t":10,"i":1,"p":{"k":["email","password"],"v":[{"t":1,"s":"ann@mail.invalid"},{"t":1,"s":"${password}"}]},"o":0}`;
    const queries = [`id=one&args=${encoded(framed(`{"t":9,"i":0,"a":[${fields}],"o":0}`))}`, `payload=${encoded(`{"t":{"t":10,"i":0,"p":{"k":["data"],"v":[${fields}]},"o":0},"f":127,"m":[]}`)}`];
    const { requests } = await recorded({}, queries.map((query, index) => ({ id: `${index}`, url: `${site}/_server?${query}` })));
    expect(requests.map(({ address }) => String(address))).toEqual(queries.map(() => `${site}/_server?[protected]`));
  });

  test("stays out with a password in a form that a server function gets", async () => {
    const pair = (name: string, value: string) => `{"t":9,"i":4,"a":[{"t":1,"s":"${name}"},{"t":1,"s":"${value}"}],"o":0}`;
    const sent = framed(`{"t":9,"i":0,"a":[{"t":0,"s":7},{"t":25,"i":1,"s":{"entries":{"t":9,"i":3,"a":[${pair("email", "ann@mail.invalid")},${pair("password", "hunter")}],"o":0}},"c":"seroval-plugins/web/FormData"}],"o":0}`);
    expect((await recorded({}, [{ id: "r", method: "POST", headers: plain, sent }])).requests[0]?.sent).toEqual({ state: "complete", text: "[protected]" } as never);
  });

  test("is read in each part of an answer, and an answer with a broken part stays out", async () => {
    const whole = `${framed('{"t":1,"s":"red shoes"}')}${framed('{"t":1,"s":"blue"}')}`;
    const script = `${framed('($R=>$R[0]={color:"blue"})($R["a"])')}`;
    const { requests } = await recorded({ typed: ["red shoes"] }, [
      { id: "whole", answered: plain, body: whole },
      { id: "broken", answered: plain, body: whole.slice(0, -2) },
      { id: "script", answered: { "content-type": "text/javascript" }, body: script },
    ]);
    expect(requests.map(({ received }) => ("text" in received ? String(received.text).replace(/;[^;]*;/gu, "|") : received.state))).toEqual(['|{"t":1,"s":"[typed:1]"}|{"t":1,"s":"blue"}', "invalid", '|($R=>$R[0]={color:"blue"})($R["a"])']);
  });

  test("stays with a marker that says no, and is no list of numbers", async () => {
    const seroval = `{"p":{"k":["text","viewOnce"],"v":[{"t":1,"s":"one"},{"t":2,"s":3}]}}`;
    const numbers = `[{"id":1,"isEphemeral":0},{"id":2,"isEphemeral":0}]`;
    const { requests } = await recorded({}, [seroval, numbers].map((body, index) => ({ id: `${index}`, body })));
    expect(requests.map(({ received }) => received)).toEqual([seroval, numbers].map((body) => ({ state: "complete", text: body }) as never));
  });

  test("stays without them", async () => {
    const steps = Object.entries(written("pinned", "text", "true")).map(([id, exchange]) => ({ id, ...exchange }));
    expect((await faultsOf({}, steps, [], [text])).held).toEqual(steps.map(({ id }) => id));
  });
});

describe("a protected message is in no place, when its marker is", () => {
  const text = "meet me at the pier";
  const markers: Readonly<Record<string, object>> = {
    "a name": { text, viewOnce: true },
    "a name with _": { is_view_once: 1, text },
    "a word": { contentState: "view_once", body: text },
    "an expiry": { text, expiresAt: 1_790_000_000 },
    "in an object of its own": { text, meta: { ephemeral: true } },
    "beside the object of the text": { content: { body: text }, meta: { viewOnce: true } },
    "around the message": { viewOnceMessage: { message: { caption: text } } },
  };
  const fields = (message: object) => Object.entries(message).every(([, value]) => typeof value !== "object");
  const query = (message: object) => new URLSearchParams(Object.fromEntries(Object.entries(message).map(([name, value]) => [name, String(value)]))).toString();
  const written = (message: object): Readonly<Record<string, Omit<Exchange, "id">>> => {
    const whole = JSON.stringify(message);
    return {
      "JSON of an answer": { body: `{"page":"kept","items":[${whole}]}` },
      "JSON that is sent": { method: "POST", headers: json, sent: `{"page":"kept","items":[${whole}]}` },
      "JSON in a text of JSON": { body: JSON.stringify({ page: "kept", data: `[${whole}]` }) },
      "JSON behind a guard": { body: `)]}'\n[${whole}]` },
      "an event stream": { answered: events, body: `data: ${whole}\n\n` },
      "lines of JSON": { answered: lines, body: `{"page":"kept"}\n${whole}\n` },
      "a script of a page": { answered: page, body: `<script>window.state = ${whole}</script>` },
      "a script without quotes": { answered: page, body: `<script>$R[1]=${whole.replace(/"(\w+)":/gu, "$1:").replaceAll("true", "!0")}</script>` },
      "an attribute of a page": { answered: page, body: `<div data-props="${whole.replaceAll('"', "&quot;")}"></div>` },
      "JSON in a form": { method: "POST", headers: form, sent: `page=kept&data=${encoded(whole)}` },
      "JSON in an address": { url: `${site}/kept?data=${encoded(whole)}` },
      "JSON in a location": { answered: { location: `${site}/kept?data=${encoded(whole)}` } },
      ...(fields(message)
        ? {
            "a form": { method: "POST", headers: form, sent: query(message) },
            "an address": { url: `${site}/kept?${query(message)}` },
            "a part after the #": { url: `${site}/kept#/send?${query(message)}` },
            "a location": { answered: { location: `/kept?${query(message)}` } },
            "a link header": { answered: { link: `</kept?${query(message)}>; rel="next"` } },
            "a refresh header": { answered: { refresh: `0; url='/kept?${query(message)}'` } },
          }
        : {}),
    };
  };

  test.each(Object.entries(markers))("%s", async (_, message) => {
    const steps = Object.entries(written(message)).map(([id, exchange]) => ({ id, ...exchange }));
    expect((await faultsOf({}, steps, [], [text, "meet"])).held).toEqual([]);
  });
});
