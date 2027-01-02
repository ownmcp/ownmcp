import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { Effect, Exit, type Schema } from "effect";
import { atOnce } from "./paced.ts";
import { clip, type Credential, type Custodian, CustodianUnavailable, establish, type Established, fromMaskedHeader, fromSetCookie, memoryCustodian, redact, type RedactedText, searching, serialized, spellings, withoutBeginning } from "./redact.ts";
import { canaries, canary, leaks } from "./test/redact-canaries.ts";

type Json = Schema.Json;

const frame = (edge: string) => `-----${edge} PRIVATE KEY-----`;

const identified = (value: string): Credential => ({ value, identified: true });

const comparing = async (...credentials: ReadonlyArray<Credential>): Promise<Established> => {
  const comparison = await Effect.runPromise(establish(["account"], [memoryCustodian("account", credentials)]));
  if (comparison._tag !== "Established") throw new Error(`The custodian ${comparison.custodian} gave no answer.`);
  return comparison;
};

const copied = async (value: Json, credentials: ReadonlyArray<string> = [], names: ReadonlyArray<string> = []): Promise<Json> =>
  Effect.runPromise(redact(value, await comparing(...credentials.map(identified)), names));

const plain = (copy: Json): Json => copy;

const redactedWith = async (value: Json, comparison: Established): Promise<Json> => plain(await Effect.runPromise(redact(value, comparison, [])));

const base64Url = (text: string) => Buffer.from(text).toString("base64url");

const escaped = (text: string) => `\\u${text.charCodeAt(0).toString(16).padStart(4, "0")}${text.slice(1)}`;

const nested = (inner: string, levels: number): string => (levels === 0 ? inner : JSON.stringify({ body: nested(inner, levels - 1) }));

const opened = (text: string, levels: number): unknown => (levels === 0 ? JSON.parse(text) : opened(JSON.parse(text).body, levels - 1));

const secret = "Canary789-first";
const other = "Canary456-other";

describe("rule 1, known values", () => {
  test("replaces a credential at the start, in the middle and at the end of a string", async () => {
    expect(await copied([`${secret} a`, `a ${secret} b`, `b ${secret}`, `${secret}${secret}`], [secret])).toEqual(["[redacted:known] a", "a [redacted:known] b", "b [redacted:known]", "[redacted:known][redacted:known]"]);
  });

  test("replaces a number, a boolean and a null whose spelling is a credential, and keeps every other scalar", async () => {
    const value = { pin: 48151623, count: 7, near: 481516230, on: true, off: false, none: null };
    expect(await copied(value, ["48151623", "true", "null"])).toEqual({ pin: "[redacted:known]", count: 7, near: 481516230, on: "[redacted:known]", off: false, none: "[redacted:known]" });
    expect(await copied(value, ["true"])).toEqual({ ...value, on: "[redacted:known]" });
  });

  test.each([1, 2, 3])("replaces a JSON-escaped and a numeric credential inside a JSON string nested %i deep, and each level is JSON again", async (levels) => {
    const leaf = `{"note":"${escaped(secret)}","pin":48151623,"count":7}`;
    const copy = await copied({ text: nested(leaf, levels - 1) }, [secret, "48151623"]);
    expect(opened(Object(copy).text, levels - 1)).toEqual({ note: "[redacted:known]", pin: "[redacted:known]", count: 7 });
  });

  test("compares a number by its value too, and the keys of nested JSON", async () => {
    expect(await copied(`{"pin":4.8151623e7,"${secret}":1}`, ["48151623", secret])).toBe('{"pin":"[redacted:known]","[redacted:known]":1}');
  });

  test("compares a long number in nested JSON by its own digits, and keeps the digits of another one", async () => {
    expect(await copied('{"pin":12345678901234567890,"id":98765432109876543210}', ["12345678901234567890"])).toBe('{"pin":"[redacted:known]","id":98765432109876543210}');
  });

  test("replaces an identified credential of 15 characters and an origin cookie of 16, and keeps an origin cookie of 15", async () => {
    const comparison = await comparing({ value: "identified-15-c", identified: true }, { value: "cookie-of-15-ch", identified: false }, { value: "cookie-of-16-cha", identified: false });
    expect(await redactedWith({ a: "identified-15-c", b: "cookie-of-15-ch", c: "cookie-of-16-cha" }, comparison)).toEqual({ a: "[redacted:known]", b: "cookie-of-15-ch", c: "[redacted:known]" });
  });

  test("replaces the stored spelling and its six encodings", async () => {
    const written = ["demo?~+/", "demo%3F~%2B%2F", "demo%3f~%2b%2f", "ZGVtbz9+Ky8=", "ZGVtbz9+Ky8", "ZGVtbz9-Ky8=", "ZGVtbz9-Ky8"];
    expect(spellings("demo?~+/").toSorted()).toEqual(written.toSorted());
    expect(await copied(written.map((spelling) => `a ${spelling} b`), ["demo?~+/"])).toEqual(written.map(() => "a [redacted:known] b"));
  });
});

describe("rule 1, a credential that is JSON itself", () => {
  const cookie = '{"sid": "abc123", "u": 7}';

  test("is replaced alone, inside a larger JSON string and beside a value under a listed name", async () => {
    const copy = await copied([cookie, `[1,${cookie}]`, `{"a":${cookie},"password":"p","sid":"abc123"}`], [cookie]);
    expect(copy).toEqual(["[redacted:known]", '[1,"[redacted:known]"]', '{"a":"[redacted:known]","password":"[redacted:name]","sid":"abc123"}']);
  });
});

describe("rule 1, a credential in other writings", () => {
  const spaced = "demo?~+/ (x)";

  test.each([
    ["a form body", new URLSearchParams({ q: spaced, page: "2" }).toString(), "q=[redacted:known]&page=2"],
    ["a URL whose encoder kept some characters", `https://example.test/?q=${encodeURI(spaced)}&page=2`, "https://example.test/?q=[redacted:known]&page=2"],
    ["digits in both cases", "q=demo%3F%7e%2B%2f%20(x)&page=2", "q=[redacted:known]&page=2"],
    ["Base64 of a longer text", `Basic ${Buffer.from(`user:${spaced}`).toString("base64")} end`, "Basic [redacted:known] end"],
    ["Base64 that follows other letters", `v1${Buffer.from(spaced).toString("base64")} end`, "[redacted:known] end"],
    ["Base64 with percent-encoded padding", `q=${encodeURIComponent(Buffer.from(`ab${spaced}`).toString("base64"))}&page=2`, "q=[redacted:known]&page=2"],
    ["Base64 of UTF-16", `a ${Buffer.from(spaced, "utf16le").toString("base64")} b`, "a [redacted:known] b"],
    ["Base64 with lines of 76", `a ${Buffer.from(`${"x".repeat(50)}${spaced}${"y".repeat(40)}`).toString("base64").replace(/.{76}/gu, "$&\r\n")} b`, "a [redacted:known] b"],
    ["an escaped slash and percent codes", '{"u":"https:\\/\\/a.test\\/?q=demo?~+\\/%20(x)","next":"b', '{"u":"https:\\/\\/a.test\\/?q=[redacted:known]","next":"b'],
    ["escapes of JSON inside percent codes", `q=${encodeURIComponent("demo?~+\\/ \\u0028x)")}&page=2`, "q=[redacted:known]&page=2"],
    ["entities of a page", "<b>demo&#x3f;~+/ &#40;x)</b>", "<b>[redacted:known]</b>"],
    ["two levels of JSON that was cut", '{"a":"{\\"b\\":\\"demo?~+\\\\/ \\\\u0028x)\\",\\"c', '{"a":"{\\"b\\":\\"[redacted:known]\\",\\"c'],
    ["JSON that was cut", '{"note":"demo?~+\\/ \\u0028x)","next":"b', '{"note":"[redacted:known]","next":"b'],
  ])("replaces it in %s", async (_, text, copy) => {
    expect(await copied(text, [spaced])).toBe(copy);
  });

  test.each([
    ["HTML", "a&b-canary-1234", "x a&amp;b-canary-1234 y"],
    ["Base64 of Latin-1", "pässwort-canary", `x ${btoa("user:pässwort-canary")} y`],
    ["Base64 for addresses", "~~??>>-secret-word", `x ${Buffer.from("user:~~??>>-secret-word").toString("base64url")}-canary y`],
    ["other hexadecimal digits than the stored ones", "s%3Acanary.sig%2B1", "x s%3acanary.sig%2b1 y"],
    ["its decoded form", "s%3Acanary.sig%2B1", "x s:canary.sig+1 y"],
    ["percent codes of two, three and four bytes", "ä€😀-canary", "x %C3%A4%E2%82%AC%f0%9f%98%80-canary y"],
    ["JSON escapes in cut text", 'Ä\\"\\\\\\n-canary', '{"note":"\\u00c4\\\\\\"\\\\\\\\\\\\n-canary'],
  ])("replaces it in %s", async (_, credential, text) => {
    const copy = await copied(text, [credential]);
    expect(copy).toContain("[redacted:known]");
    expect(copy).not.toContain("canary");
  });

  test("replaces a quoted cookie also without its quotes, and counts an origin cookie without them", async () => {
    const comparison = await comparing({ value: '"ajax:5150123456789"', identified: true }, { value: '"origin-of-15-ch"', identified: false }, { value: '"origin-of-16-chr"', identified: false });
    expect(await redactedWith(["ajax:5150123456789", '"ajax:5150123456789"', "origin-of-15-ch", "origin-of-16-chr"], comparison)).toEqual(["[redacted:known]", '"[redacted:known]"', "origin-of-15-ch", "[redacted:known]"]);
  });
});

describe("the output of a program", () => {
  test("loses a cookie in the headers that Node prints, on one line and on several", async () => {
    const headers = { "set-cookie": ["sid=unknown-canary; Path=/", "b=unknown-canary"], host: "example.test", via: "a".repeat(80) };
    for (const text of [inspect({ headers }), inspect({ headers }, { compact: false })]) {
      const copy = await copied(text);
      expect(copy).not.toContain("unknown-canary");
      expect(copy).toContain("example.test");
    }
  });
});

describe("the keys of an object", () => {
  test("lose a credential, a parameter and a token, and two equal markers keep both values", async () => {
    const url = "https://example.test/?access_token=";
    expect(await copied({ [secret]: 1, [other]: 2, [`${url}a`]: 3, [`${url}b`]: 4, "Bearer abc": 5, plain: 6 }, [secret, other])).toEqual({
      "[redacted:known]": 1,
      "[redacted:known:2]": 2,
      [`${url}[redacted:param]`]: 3,
      [`${url}[redacted:param:2]`]: 4,
      "Bearer [redacted:shape]": 5,
      plain: 6,
    });
  });

  test("keep their brackets when a marker gets a counter", async () => {
    expect(Object.keys(Object(await copied({ [`${secret} a[0]`]: 1, [`${other} a[0]`]: 2 }, [secret, other])))).toEqual(["[redacted:known] a[0]", "[redacted:known:2] a[0]"]);
  });

  test("keep a marker that was in the input apart from a new one", async () => {
    expect(await copied({ [secret]: 1, "[redacted:known]": 2 }, [secret])).toEqual({ "[redacted:known:2]": 1, "[redacted:known]": 2 });
  });

  test("stay ordinary keys when they name a prototype", async () => {
    const copy = await copied(JSON.parse(`{"__proto__":{"password":"p"},"text":"{\\"__proto__\\":\\"${secret}\\"}"}`), [secret]);
    expect(JSON.stringify(copy)).toBe('{"__proto__":{"password":"[redacted:name]"},"text":"{\\"__proto__\\":\\"[redacted:known]\\"}"}');
  });
});

describe("the comparison", () => {
  const accountOne = memoryCustodian("one", [identified(secret)]);
  const accountTwo = memoryCustodian("two", [identified(other)]);
  const companion = memoryCustodian("companion", [identified("Canary123-companion")]);
  const refusing: Custodian = { id: "two", find: () => Effect.fail(new CustodianUnavailable({ custodian: "two" })) };

  test.each([
    { serving: "one", required: ["one", "two"] as const, custodians: [accountOne, accountTwo], planted: [secret, other] },
    { serving: "companion", required: ["one", "two", "companion"] as const, custodians: [accountOne, accountTwo, companion], planted: [secret, other, "Canary123-companion"] },
  ])("covers both accounts and the serving session $serving", async ({ required, custodians, planted }) => {
    const comparison = await Effect.runPromise(establish([...required], custodians));
    if (comparison._tag !== "Established") throw new Error("The comparison is not established.");
    expect(await redactedWith([...planted], comparison)).toEqual(planted.map(() => "[redacted:known]"));
  });

  test("is unavailable, and names the custodian, when a required one is absent or fails", async () => {
    const results = await Effect.runPromise(Effect.forEach([[accountOne, accountTwo, companion], [accountOne, companion], [accountOne, refusing, companion]], (custodians) => establish(["one", "two", "companion"], custodians)));
    expect(results.map((result) => (result._tag === "Unavailable" ? result.custodian : result._tag))).toEqual(["Established", "two", "two"]);
  });

  test("gives no copy when a custodian fails on the value after it answered", async () => {
    const late: Custodian = { id: "one", find: (text) => (text.includes("result") ? Effect.fail(new CustodianUnavailable({ custodian: "one" })) : Effect.succeed([])) };
    const comparison = await Effect.runPromise(establish(["one"], [late]));
    if (comparison._tag !== "Established") throw new Error("The comparison is not established.");
    expect(await Effect.runPromiseExit(redact({ first: "a", then: "the result" }, comparison, []))).toEqual(Exit.fail(new CustodianUnavailable({ custodian: "one" })));
  });
});

describe("JSON inside a longer text", () => {
  const signed = `${base64Url('{"alg":"HS256"}')}.${base64Url('{"sub":"a"}')}.unknown-canary`;

  test.each<[string, Json]>([
    ["a pair", { headers: [{ name: "Cookie", value: "sid=unknown-canary" }] }],
    ["a list", { headers: { "set-cookie": ["sid=unknown-canary"] } }],
    ["a number", { password: 48151623 }],
    ["a header line", { log: "GET /\nCookie: sid=unknown-canary\nHost: a" }],
    ["a bearer value", { log: "line\nBearer unknown-canary" }],
    ["a signed token", { log: `line\n${signed}` }],
  ])("loses %s in a server-sent event, and stays JSON", async (_, inner) => {
    const copy = String(await copied(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify(inner) }] } })}\n\n`));
    expect(copy).not.toMatch(/unknown-canary|48151623/u);
    expect(copy).toStartWith("event: message\ndata: {");
    expect(() => JSON.parse(JSON.parse(copy.slice(copy.indexOf("{"))).result.content[0].text)).not.toThrow();
  });

  test.each([
    ["after a guard", ')]}\'\n{"password":1234,"page":2}', ')]}\'\n{"password":"[redacted:name]","page":2}'],
    ["with a key that is there twice", 'x {"password":"abc","password":{"a":1}}', 'x {"password":{"a":1}}'],
    ["behind the time of a log line", '[06:53:18.120] INFO (#1): x {"password":1234,"page":2}', '[06:53:18.120] INFO (#1): x {"password":"[redacted:name]","page":2}'],
    ["a pair whose name comes before its key", 'message="{\\"name\\":\\"Login\\",\\"key\\":\\"password\\",\\"value\\":\\"abc\\"}"', 'message="{\\"name\\":\\"Login\\",\\"key\\":\\"password\\",\\"value\\":\\"[redacted:name]\\"}"'],
    ["a pair in capital letters", '[info] {"NAME":"password","VALUE":"abc"}', '[info] {"NAME":"password","VALUE":"[redacted:name]"}'],
    ["a list that was cut in its first value", '{"token":["0123456789abcdef', '{"token":[[redacted:name]'],
    ["a list in a string that was cut in its first value", '{"body":"{\\"token\\":[\\"0123456789abcdef', '{"body":"{\\"token\\":[[redacted:name]'],
    ["a list with a long first value", `log {"token":["${"a1".repeat(5000)}"`, 'log {"token":[[redacted:name]'],
    ["a printed list with a long first value", `{ token: [ '${"a1".repeat(5000)}' ], host: 'x' }`, "{ token: [ [redacted:name]], host: 'x' }"],
    ["a line that names a list", '  "set-cookie": ["a=b", "c=d"],\n  "page": [2]', '  "set-cookie": [[redacted:name]],\n  "page": [2]'],
    ["three lines of objects", '{"password":1}\nx\n{"password":2}\n{"page":3}', '{"password":"[redacted:name]"}\nx\n{"password":"[redacted:name]"}\n{"page":3}'],
    ["one object per line", '{"password":1234}\n{"page":2}\n', '{"password":"[redacted:name]"}\n{"page":2}\n'],
    ["a string literal", '"https://example.test/?access_token=abc"', '"https://example.test/?access_token=[redacted:param]"'],
    ["the value of a header", 'x Cookie: {"a":"b"}', "x Cookie: [redacted:header]"],
    ["nothing to replace", 'see [1, 2] and { "a": 1 }', 'see [1, 2] and { "a": 1 }'],
  ])("is read %s", async (_, text, copy) => {
    expect(await copied(text)).toBe(copy);
  });
});

describe("rule 2, names", () => {
  test("replaces a string under a listed name at any depth and in any case, and keeps the shape of an object and an array there", async () => {
    const value = { a: [{ b: { PassWord: "p", "X-CSRF-Token": "c", my_xsrf: "x", "X-Extra": "e", note: "n" } }], cookie: { theme: "dark" }, Cookie: ["a", ["b", 1, null]] };
    expect(await copied(value, [], ["x-extra"])).toEqual({ a: [{ b: { PassWord: "[redacted:name]", "X-CSRF-Token": "[redacted:name]", my_xsrf: "[redacted:name]", "X-Extra": "[redacted:name]", note: "n" } }], cookie: { theme: "dark" }, Cookie: ["[redacted:name]", ["[redacted:name]", "[redacted:name]", null]] });
  });

  test("replaces a token or a session from 16 characters on and without white space", async () => {
    const value = [{ token: "eight-ch" }, { token: "twenty-characters-ab" }, { session: "sixteen-chars-ab" }, { session: "twenty characters ab" }];
    expect(await copied(value)).toEqual([{ token: "eight-ch" }, { token: "[redacted:name]" }, { session: "[redacted:name]" }, { session: "twenty characters ab" }]);
  });

  test("replaces a number under a listed name, and keeps one under token and session", async () => {
    expect(await copied({ password: 12345678, token: 1234567890123456, session: 3, secretary: 7 })).toEqual({ password: "[redacted:name]", token: 1234567890123456, session: 3, secretary: 7 });
  });

  test("reads the pair form with key and with capital letters", async () => {
    const pairs = [{ key: "password", value: "a" }, { Name: "Cookie", Value: "b" }, { name: "Login", key: "cookie", value: "c" }, { name: "token", value: "twenty-characters-ab" }, { name: "session", key: "password", value: "d" }];
    expect(await copied(pairs)).toEqual([{ key: "password", value: "[redacted:name]" }, { Name: "Cookie", Value: "[redacted:name]" }, { name: "Login", key: "cookie", value: "[redacted:name]" }, { name: "token", value: "[redacted:name]" }, { name: "session", key: "password", value: "[redacted:name]" }]);
    expect(await copied(`message="${JSON.stringify(JSON.stringify(pairs.at(-1))).slice(1, -1)}"`)).toBe(String.raw`message="{\"name\":\"session\",\"key\":\"password\",\"value\":\"[redacted:name]\"}"`);
  });

  test("replaces a value one object below a listed name, and in a pair with id", async () => {
    const value = { pass: [{ existing: "a", value: "b" }], password: { type: "string", value: "c" }, fields: [{ id: "password", value: "d" }, { id: "email", value: "e" }], cookie: { type: "session", value: "a=b" }, note: { value: "f" } };
    const copy = { pass: [{ existing: "[redacted:name]", value: "[redacted:name]" }], password: { type: "string", value: "[redacted:name]" }, fields: [{ id: "password", value: "[redacted:name]" }, { id: "email", value: "e" }], cookie: { type: "session", value: "[redacted:name]" }, note: { value: "f" } };
    expect(await copied(value)).toEqual(copy);
    expect(await copied(`${JSON.stringify(value).slice(0, -1)},"next":"x`)).toBe(`${JSON.stringify(copy).slice(0, -1)},"next":"x`);
  });

  test("replaces each text below a password name but one that describes it, and a value beside a password name", async () => {
    const value = {
      plainPassword: { first: "a", second: "b" },
      credentials: [{ type: "password", value: "c", temporary: false }, { type: "text", value: "d" }],
      password: [{ current: "e", new: ["f", { again: "g" }], type: "string", label: "Password", minLength: 8 }, { next: "h", error: { text: "Too short" } }],
      note: { title: "Your password", value: "i", type: "text" },
    };
    const copy = {
      plainPassword: { first: "[redacted:name]", second: "[redacted:name]" },
      credentials: [{ type: "password", value: "[redacted:name]", temporary: false }, { type: "text", value: "d" }],
      password: [{ current: "[redacted:name]", new: ["[redacted:name]", { again: "[redacted:name]" }], type: "string", label: "Password", minLength: 8 }, { next: "[redacted:name]", error: { text: "Too short" } }],
      note: value.note,
    };
    expect(await copied(value)).toEqual(copy);
    expect(await copied(`${JSON.stringify(value).slice(0, -1)},"next":"x`)).toBe(`${JSON.stringify(copy).slice(0, -1)},"next":"x`);
    expect(await copied(`message="${JSON.stringify(JSON.stringify(value)).slice(1, -1)},"`)).toBe(`message="${JSON.stringify(JSON.stringify(copy)).slice(1, -1)},"`);
  });

  test("replaces the value of a pair whose name is listed, a list and a number included", async () => {
    const pairs = [{ name: "Cookie", value: "a=b" }, { name: "set-cookie", value: ["a=b"] }, { name: "password", value: 1234 }, { name: "Accept", value: "text/html" }];
    expect(await copied(pairs)).toEqual([{ name: "Cookie", value: "[redacted:name]" }, { name: "set-cookie", value: ["[redacted:name]"] }, { name: "password", value: "[redacted:name]" }, { name: "Accept", value: "text/html" }]);
  });

  test.each(["cookie", "set-cookie", "authorization", "proxy-authorization", "password", "secret", "access_token", "refresh_token", "id_token", "api_key", "private_key", "passwd", "passphrase", "session_password", "newPassword", "user[password]", "accessToken", "client_secret", "clientSecret", "x-api-key", "apiKey", "auth_token", "X-Auth-Token", "session_id", "ID-Token"])("counts %s as listed", async (name) => {
    expect(await copied({ [name]: "a", text: `${name}=a` })).toEqual({ [name]: "[redacted:name]", text: `${name}=[redacted:param]` });
  });
});

describe("rule 2 in JSON that was cut", () => {
  test.each([
    ["a pair", '{"headers":[{"name":"Cookie","value":"a=b"},{"name":"Accept","value":"c"}]', '{"headers":[{"name":"Cookie","value":"[redacted:name]"},{"name":"Accept","value":"c"}]'],
    ["a pair whose object was cut", '{"headers":[{"name":"Cookie","value":"a=b","path":"', '{"headers":[{"name":"Cookie","value":"[redacted:name]","path":"'],
    ["a pair with fields between whose object was cut", '{"fields":[{"name":"password","type":"text","size":3,"value":"a","x":"', '{"fields":[{"name":"password","type":"text","size":3,"value":"[redacted:name]","x":"'],
    ["a pair with a field between", '{"fields":[{"name":"password","type":"text","size":3,"value":"a"},{"name":"x', '{"fields":[{"name":"password","type":"text","size":3,"value":"[redacted:name]"},{"name":"x'],
    ["a pair with key", '{"tags":[{"Key":"password","Value":"a"},{"Key":"x', '{"tags":[{"Key":"password","Value":"[redacted:name]"},{"Key":"x'],
    ["a list of numbers", '{"password":[-1234,2],"page":2,"next":"b', '{"password":[[redacted:name]],"page":2,"next":"b'],
    ["a name with dots", '{"li.csrf.token":"a","next":"b', '{"li.csrf.token":"[redacted:name]","next":"b'],
    ["a URL before another field", '{"url":"https://example.test/?access_token=abc","title":"keep', '{"url":"https://example.test/?access_token=[redacted:param]","title":"keep'],
    ["a number", '{"password":12345678,"page":2,"next":"b', '{"password":[redacted:name],"page":2,"next":"b'],
    ["a list", '{"set-cookie":["a=[1] ","c=d"],"page":2,"next":"b', '{"set-cookie":[[redacted:name]],"page":2,"next":"b'],
    ["a list that was cut", '{"page":2,"set-cookie":["a=[1] ","c=', '{"page":2,"set-cookie":[[redacted:name]'],
    ["one level", '{"password":"a\\"b","page":"2","token":"twenty-characters-ab","next":"c', '{"password":"[redacted:name]","page":"2","token":"[redacted:name]","next":"c'],
    ["two levels", '{"body":"{\\"password\\":\\"p\\",\\"page\\":\\"2', '{"body":"{\\"password\\":\\"[redacted:name]\\",\\"page\\":\\"2'],
    ["three levels", '{"a":"{\\"b\\":\\"{\\\\\\"password\\\\\\":\\\\\\"p\\\\\\",\\\\\\"page\\\\\\":\\\\\\"2', '{"a":"{\\"b\\":\\"{\\\\\\"password\\\\\\":\\\\\\"[redacted:name]\\\\\\",\\\\\\"page\\\\\\":\\\\\\"2'],
    ["inside the value", '{"page":"2","password":"abc', '{"page":"2","password":"[redacted:name]'],
  ])("replaces a string under a listed name, %s", async (_, text, copy) => {
    expect(await copied(text)).toBe(copy);
  });
});

describe("rule 3, parameters and header lines", () => {
  test.each([
    ["a URL", "https://example.test/cb?access_token=abc.def&page=2", "https://example.test/cb?access_token=[redacted:param]&page=2"],
    ["a URL with an encoded name", "https://example.test/cb?page=2&access%5Ftoken=abc#top", "https://example.test/cb?page=2&access%5Ftoken=[redacted:param]#top"],
    ["a form body", "user=a&password=two+words", "user=a&password=[redacted:param]"],
    ["the first field of a form body", "password=two%20words&user=a", "password=[redacted:param]&user=a"],
    ["a nested field of a form body", "user%5Bname%5D=a&user%5Bpassword%5D=b", "user%5Bname%5D=a&user%5Bpassword%5D=[redacted:param]"],
    ["a form body with a number sign", "user=a&password=ab#cd", "user=a&password=[redacted:param]"],
    ["a fragment", "https://example.test/cb#access_token=abc&page=2", "https://example.test/cb#access_token=[redacted:param]&page=2"],
    ["a multipart body", '--b\r\nContent-Disposition: form-data; name="password"\r\nContent-Type: text/plain\r\n\r\nabc\r\n--b--', '--b\r\nContent-Disposition: form-data; name="password"\r\nContent-Type: text/plain\r\n\r\n[redacted:param]\r\n--b--'],
    ["a hidden field", '<input type="hidden" name="loginCsrfParam" value="abc"/>', '<input type="hidden" name="loginCsrfParam" value="[redacted:param]"/>'],
    ["a hidden field without quotes", "<input name=csrf type=hidden value=abc><b>x</b>", "<input name=csrf type=hidden value=[redacted:param]><b>x</b>"],
    ["an element of XML", '<o:Password Type="text">a b</o:Password><Next>x</Next>', '<o:Password Type="text">[redacted:name]</o:Password><Next>x</Next>'],
    ["a protected section of XML", "<Password><![CDATA[a<b>c]]></Password><Next>x</Next>", "<Password><![CDATA[[redacted:name]]]></Password><Next>x</Next>"],
    ["a hidden field behind a script", '<input type="password" oninput="this.value=this.value.trim()" name="password" value="abc">', '<input type="password" oninput="this.value=this.value.trim()" name="password" value="[redacted:param]">'],
    ["a hidden field behind a comparison", '<input type="password" oninput="if(a>b)x()" name="password" value="abc">', '<input type="password" oninput="if(a>b)x()" name="password" value="[redacted:param]">'],
    ["a field without a name", `<input type="password" value="abc"><input type="text" value="abc">`, `<input type="password" value="[redacted:param]"><input type="text" value="abc">`],
    ["a field that a browser fills in", `<input autocomplete="current-password" name="field1" value="abc">`, `<input autocomplete="current-password" name="field1" value="[redacted:param]">`],
    ["a hidden field behind a title", '<input title="Set name=value" name="csrf_token" value="abc">', '<input title="Set name=value" name="csrf_token" value="[redacted:param]">'],
    ["a nested field of a page", '<input name="user[password]" value="abc">', '<input name="user[password]" value="[redacted:param]">'],
    ["a meta tag", "<meta content='abc' name='csrf-token'>", "<meta content='[redacted:param]' name='csrf-token'>"],
    ["JSON in HTML", "<code>{&quot;csrfToken&quot;:&quot;abc&quot;}</code>", "<code>{&quot;csrfToken&quot;:&quot;[redacted:name]&quot;}</code>"],
    ["an inline script with escapes", String.raw`<script>d='\x7b\x22password\x22:\x22two words\x22\x7d'</script>`, String.raw`<script>d='\x7b\x22password\x22:\x22[redacted:name]\x22\x7d'</script>`],
    ["an inline script", '<script>window.D={user:"a",csrfToken:"abc"}</script>', '<script>window.D={user:"a",csrfToken:"[redacted:name]"}</script>'],
    ["a Python dictionary", "{'User-Agent': 'x', 'Cookie': 'a=b'}", "{'User-Agent': 'x', 'Cookie': '[redacted:name]'}"],
    ["a Node object", "{ user: 'a', password: 'abc' }", "{ user: 'a', password: '[redacted:name]' }"],
    ["a password with an at sign in a URL", "https://user:a@b@example.test/x.git", "https://user:[redacted:param]@example.test/x.git"],
    ["a token as the user of a URL", "https://0123456789abcdef@example.test/x.git", "https://[redacted:param]@example.test/x.git"],
    ["a token as the user of a URL with an empty password", "https://0123456789abcdef:@example.test/x.git", "https://[redacted:param]@example.test/x.git"],
    ["a token as the user of a URL with a fixed password", "https://0123456789abcdef:x-oauth-basic@example.test", "https://[redacted:param]@example.test"],
    ["a list in the output of Node", "{ 'set-cookie': [ 'a=b]; Path=/', 'c=d' ], host: 'x' }", "{ 'set-cookie': [ [redacted:name]], host: 'x' }"],
    ["a key header in quotes", "curl -H 'X-Api-Key: abc' https://example.test", "curl -H 'X-Api-Key: [redacted:header]' https://example.test"],
    ["a CSRF header in the middle of a line", "sent X-CSRF-Token: abc", "sent X-CSRF-Token: [redacted:header]"],
    ["the code of an OAuth redirect", "see https://example.test/cb?code=abcdefgh&state=xyz", "see https://example.test/cb?code=[redacted:param]&state=xyz"],
    ["the code of an OAuth redirect in a form body", "code=abcdefgh&state=xyz&page=2", "code=[redacted:param]&state=xyz&page=2"],
    ["the code of a redirect in a fragment", "https://example.test/cb#code=abcdefgh&state=xyz", "https://example.test/cb#code=[redacted:param]&state=xyz"],
    ["the code of a redirect inside a parameter", "https://example.test/?next=%2Fcb%3Fcode%3Dabcdefgh%26state%3Dxyz", "https://example.test/?next=%2Fcb%3Fcode%3D[redacted:param]%26state%3Dxyz"],
    ["a parameter inside another one", "https://example.test/cb?state=access_token%3Dabc&page=2", "https://example.test/cb?state=access_token%3D[redacted:param]&page=2"],
    ["the exchange of a code", "grant_type=authorization_code&code=abcdefgh&code_verifier=ijklmnop&page=2", "grant_type=authorization_code&code=[redacted:param]&code_verifier=[redacted:param]&page=2"],
    ["a line of pairs with signs in the value", 'HOST=x\nPASSWORD=ab#c&d"e\nPORT=1', "HOST=x\nPASSWORD=[redacted:param]\nPORT=1"],
    ["an assignment in a script", '<script>window.csrfToken = "abc";</script>', '<script>window.csrfToken = "[redacted:name]";</script>'],
    ["a header in the middle of a line that the caller named", "sent X-Extra: abc", "sent X-Extra: [redacted:header]"],
    ["a set-cookie header after a time", "12:00 < Set-Cookie: a=b", "12:00 < Set-Cookie: [redacted:header]"],
    ["a proxy header after a time", "12:00 > Proxy-Authorization: Digest a", "12:00 > Proxy-Authorization: [redacted:header]"],
    ["a token header after a time", "12:00 > X-Auth-Token: a", "12:00 > X-Auth-Token: [redacted:header]"],
    ["an uppercase field", '<INPUT\nNAME="csrf" VALUE="abc">', '<INPUT\nNAME="csrf" VALUE="[redacted:param]">'],
    ["numbered HTML entities", "{&#34;csrfToken&#x22;:&#34;abc&#34;}", "{&#34;csrfToken&#x22;:&#34;[redacted:name]&#34;}"],
    ["a multipart field with two headers", '--b\r\nContent-Disposition: form-data; name="password"\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: 8bit\r\n\r\nabc\r\n--b--', '--b\r\nContent-Disposition: form-data; name="password"\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: 8bit\r\n\r\n[redacted:param]\r\n--b--'],
    ["a password with a colon in a URL", "https://user:a:b@example.test/x.git", "https://user:[redacted:param]@example.test/x.git"],
    ["the lines under a password", "request:\n  password: abc\n  page: 2\nstatus: 1", "request:\n  password: [redacted:header]\n  page: 2\nstatus: 1"],
    ["the user part of a URL", "https://user:abc@example.test/x.git", "https://user:[redacted:param]@example.test/x.git"],
    ["a log line of pairs", "level=error status=401 access_token=abc123 password=hunter2", "level=error status=401 access_token=[redacted:param] password=[redacted:param]"],
    ["lines of pairs", "HOST=x\nPASSWORD=hunter2\nPORT=1", "HOST=x\nPASSWORD=[redacted:param]\nPORT=1"],
    ["a pair with a quoted value", 'user=a password="two \\"words\\" more" page=2', "user=a password=[redacted:name] page=2"],
    ["a pair in quotes", "curl -d 'password=abc' https://example.test", "curl -d 'password=[redacted:param] https://example.test"],
    ["a token with a plus sign", "https://example.test/?token=AbCdEf+GhIjKlMnOpQrSt/uv&page=2", "https://example.test/?token=[redacted:param]&page=2"],
    ["a header in the middle of a line", "request failed: Authorization: Digest abc, x=1\nnext", "request failed: Authorization: [redacted:header]\nnext"],
    ["a header in quotes", `curl -H 'Cookie: a="b c"; d=e' https://example.test`, "curl -H 'Cookie: [redacted:header]' https://example.test"],
    ["a quoted line at the start", "'password: a b' was refused", "'password: [redacted:header]' was refused"],
    ["a header with a quoted value", "{ Authorization: 'Digest a b', host: 'example.test' }", "{ Authorization: '[redacted:name]', host: 'example.test' }"],
    ["a URL inside a parameter", "https://example.test/?next=https%3A%2F%2Fexample.test%2Fcb%3Faccess_token%3Dabc%26page%3D2", "https://example.test/?next=https%3A%2F%2Fexample.test%2Fcb%3Faccess_token%3D[redacted:param]%26page%3D2"],
    ["a header line that is indented under another", "request: GET /\n  Cookie: a=b\n  Accept: text/html", "request: GET /\n  Cookie: [redacted:header]\n  Accept: text/html"],
    ["the lines that a printed object has under a cookie", "{\n  url: 'a',\n  cookie: {\n    sid: 'abc',\n    theme: 'dark'\n  }\n}", "{\n  url: 'a',\n  cookie: [redacted:header]\n}"],
    ["a folded header whose next line looks like another", "Cookie: a=b;\r\n sid:c=d\r\nHost: example.test", "Cookie: [redacted:header]\r\nHost: example.test"],
    ["a quoted line whose quote never ends", "'token: 0123456789abcdef\n  secret: 'abc", "'token: [redacted:header]\n  secret: '[redacted:name]"],
    ["a header under a quoted line", "'token: 0123456789abcdef\n  > cookie: a=b\n  > token: 'c", "'token: 0123456789abcdef\n  > cookie: [redacted:header]"],
    ["a token above the lines of a stack", "token: 0123456789abcdef\n    at read (a.ts:3)\nnext", "token: [redacted:header]\nnext"],
    ["a token above a deeper line with a name", "token: 0123456789abcdef\n  host: a\nnext", "token: [redacted:header]\nnext"],
    ["a line without a name on the depth of its header", "request:\n  Cookie: a=b;\n  c=d\n  page: 2", "request:\n  Cookie: [redacted:header]\n  page: 2"],
    ["a password that an error message quotes", "password: 'abc': too short", "password: '[redacted:name]': too short"],
    ["a password that an error message quotes in a sentence", "Invalid value for password: 'abc': must be 12 characters", "Invalid value for password: '[redacted:name]': must be 12 characters"],
    ["a password that an error message quotes twice", 'field password: "abc": invalid', 'field password: "[redacted:name]": invalid'],
    ["a secret that an error message quotes behind an arrow", "secret => 'abc': bad", "secret => '[redacted:name]': bad"],
    ["a password in quotes on the line after its label", "password:\n'abc': too short", "password:\n'[redacted:name]': too short"],
    ["a quoted name on the line after a label", "Response headers:\n'set-cookie': 'a=b'", "Response headers:\n'set-cookie': '[redacted:name]'"],
    ["a header line that is folded", "Cookie: a=b;\r\n c=d\r\nHost: example.test", "Cookie: [redacted:header]\r\nHost: example.test"],
    ["a header line", "GET / HTTP/1.1\r\nAuthorization: Digest abc\r\nHost: example.test", "GET / HTTP/1.1\r\nAuthorization: [redacted:header]\r\nHost: example.test"],
  ])("replaces the value in %s and keeps the rest", async (_, text, copy) => {
    expect(await copied(text, [], ["x-extra"])).toBe(copy);
  });
});

describe("rule 4, shapes", () => {
  const signed = `${base64Url(' \n{"alg":"HS256"}')}.${base64Url('{"sub":"a"}')}.c2lnbmF0dXJl`;
  const direct = `${base64Url('{"alg":"dir","enc":"A256GCM"}')}..aXY.Y2lwaGVy.dGFn`;
  const unsigned = `${base64Url('{"alg":"none"}')}.${base64Url('{"sub":"a"}')}.`;

  test.each([
    ["a signed token whose header starts with white space", `a ${signed} b`, "a [redacted:shape] b"],
    ["a directly encrypted token with an empty key segment", `a ${direct} b`, "a [redacted:shape] b"],
    ["a token with an empty signature", `a ${unsigned} b`, "a [redacted:shape] b"],
    ["a signed token after a prefix", `id-${signed} jwt_${signed} session.${signed}`, "id-[redacted:shape] jwt_[redacted:shape] session.[redacted:shape]"],
    ["a signed token with padding", `${Buffer.from('{"alg":"none"}').toString("base64")}.${Buffer.from('{"a":1}').toString("base64")}.c2ln`, "[redacted:shape]"],
    ["a bearer value after a very long gap elsewhere", `bearer${" ".repeat(4_000_000)};\nx Bearer abc`, `bearer${" ".repeat(4_000_000)};\nx Bearer [redacted:shape]`],
    ["a bearer value after a space", "Bearer abc123", "Bearer [redacted:shape]"],
    ["a bearer value after a tab", "bEARER\tabc123", "bEARER\t[redacted:shape]"],
    ["a bearer value after an encoded space", "a=bearer%20abc123&b=2", "a=bearer%20[redacted:shape]"],
  ])("replaces %s", async (_, text, copy) => {
    expect(await copied(text)).toBe(copy);
  });

  test("replaces a private key, also one that was cut", async () => {
    const key = `${frame("BEGIN RSA")}\nabc\n${frame("END RSA")}`;
    expect(await copied([`PRIVATE_KEY=${key}\nPORT=1`, `see ${key.slice(0, 40)}`])).toEqual(["PRIVATE_KEY=[redacted:param]\nPORT=1", "see [redacted:shape]"]);
  });

  test("replaces a token whose header is very long, and one after two prefixes", async () => {
    const long = `${base64Url(JSON.stringify({ alg: "RS256", x5c: ["a".repeat(9000)] }))}.${base64Url("{}")}.c2ln`;
    expect(await copied([long, `prod-export-${signed}`])).toEqual(["[redacted:shape]", "prod-export-[redacted:shape]"]);
  });

  test.each(["dXNlcjpwY", "dXNlcjpwYXNzMQ="])("replaces the cut Basic value %s", async (value) => {
    expect(await copied(`Basic ${value}`)).toBe("Basic [redacted:shape]");
  });

  test("replaces a Basic value in Latin-1 and in URL-safe Base64, after a tab, and a Bearer value after two spaces", async () => {
    const values = [Buffer.from("jürgen:pass", "latin1").toString("base64"), Buffer.from("user:~~>>??").toString("base64url")];
    expect(await copied([`Basic ${values[0]}`, `Basic\t${values[1]}`, "Bearer  abc"])).toEqual(["Basic [redacted:shape]", "Basic\t[redacted:shape]", "Bearer  [redacted:shape]"]);
  });

  test("replaces a user name and password after Basic", async () => {
    expect(await copied([`Basic ${Buffer.from("user:pass").toString("base64")} end`, `basic%20${encodeURIComponent(Buffer.from("jürgen:pass").toString("base64"))}&b=2`])).toEqual(["Basic [redacted:shape] end", "basic%20[redacted:shape]&b=2"]);
  });

  test("keeps dotted identifiers", async () => {
    expect(await copied("com.example.app a.b.c 1.2.3.4.5")).toBe("com.example.app a.b.c 1.2.3.4.5");
  });
});

test.each(['Bearer realm="example", error="invalid_token"', 'Bearer error="insufficient_scope"', "https://example.test/?country=DE&code=52062&state=NRW", "https://example.test/issues?state=open&code=404", "password_policy=strict password_length=3", "https://example.test/?country_code=DE&state=CA", "https://example.test/?code=DE&page=2", "exit code=404 state=failed", "ssh://git@example.test/x.git", "https://example.test/@name", "session: 3 of 5", "Authorization is required", "Basic usage: see below", "a basic understanding of tokens", "the session: 20 minutes are left", "tokenizer=fast secretary=ann", "Step 2: password reset", 'say "secret" and wait', "C:\\Temp\\Reports\\New"])(
  "keeps the ordinary text %s",
  async (text) => {
    expect(await copied(text, [secret])).toBe(text);
  },
);

test("a country code and an error code in JSON stay beside a state", async () => {
  const value = { code: "DE", state: "BY", error: { code: 404, state: "failed" }, text: '{"code":"DE","state":"BY"}' };
  expect(await copied(value)).toEqual(value);
});

test("the marker names the first rule that applies and is the same for two different credentials", async () => {
  expect(await copied({ password: secret, a: secret, b: other }, [secret, other])).toEqual({ password: "[redacted:known]", a: "[redacted:known]", b: "[redacted:known]" });
});

test("joined Set-Cookie headers give each cookie, and a cookie that is removed gives none", () => {
  const values = (header: string) => fromSetCookie(header).map(({ value }) => value);
  expect(values("a=cookie-one; Path=/\nsid=cookie-two=2 ; Path=/v1970")).toEqual(["cookie-one", "cookie-two=2"]);
  expect(values("a=cookie-one; Expires=Wed, 21 Oct 2099 07:28:00 GMT, sid=cookie-two; Max-Age=0600")).toEqual(["cookie-one", "cookie-two"]);
  expect(values("sid=cookie-one; Max-Age=3600; Path=/")).toEqual(["cookie-one"]);
  expect(values("sid=deleted-cookie; Expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0")).toEqual([]);
});

test("a cookie of fewer than 8 characters is a setting, and leaves ordinary text alone", async () => {
  expect([...fromSetCookie("theme=1; Path=/"), ...fromSetCookie("lang=en; Path=/")]).toEqual([]);
  const value = { page: 1, text: "2026-12-21, Machine learning engineer, Benchmark Energy" };
  expect(await redactedWith(value, await comparing(identified("1234567")))).toEqual(value);
  expect(await copied("Machine learning engineer", ["1"])).toBe("Machine learning engineer");
});

test("a masked header gives its credential under any scheme, and each of its cookies", () => {
  const values = (name: string, value: string) => fromMaskedHeader(name, value).map((credential) => credential.value);
  expect(values("Authorization", "token opaque")).toEqual(["token opaque", "opaque"]);
  expect(values("authorization", "Basic dTpw")).toEqual(["Basic dTpw", "dTpw"]);
  expect(values("X-Note", "two words")).toEqual(["two words"]);
  expect(values("Proxy-Authorization", "token opaque")).toEqual(["token opaque", "opaque"]);
  expect(values("X-Upstream-Auth", "Basic dTpw")).toEqual(["Basic dTpw", "dTpw"]);
  expect(values("Cookie", "a=one; b=two=2")).toEqual(["a=one; b=two=2", "one", "two=2"]);
});

test("a Set-Cookie header and a masked header give credentials that are replaced where they stand alone", async () => {
  const credentials = [...fromSetCookie("sid=set-cookie-value; Path=/; HttpOnly"), ...fromMaskedHeader("Authorization", "Bearer opaque-value"), ...fromMaskedHeader("X-Session", "whole header value")];
  expect(await copied(["set-cookie-value", "opaque-value", "whole header value", "Path=/"], credentials.map(({ value }) => value))).toEqual(["[redacted:known]", "[redacted:known]", "[redacted:known]", "Path=/"]);
});

describe("clip", () => {
  test("cuts a redacted line at a character boundary, and no part of a credential that crossed the cut is left", async () => {
    const comparison = await comparing(identified(canary("sessionCookie")));
    const line = await Effect.runPromise(redact(`${"x".repeat(90)}${canary("sessionCookie")}${"y".repeat(86)}`, comparison, []));
    expect(plain(clip(line, 100))).toBe(`${"x".repeat(90)}[redacted:`);
    const wide = await Effect.runPromise(redact(`${"x".repeat(99)}€uro`, comparison, []));
    expect(plain(clip(wide, 100))).toBe("x".repeat(99));
  });

  test("takes redacted text alone, and a redacted value after it was serialized", async () => {
    const takesPlainText: string extends Parameters<typeof clip>[0] ? true : false = false;
    expect(takesPlainText).toBe(false);
    const copy = await Effect.runPromise(redact({ a: secret }, await comparing(identified(secret)), []));
    expect(plain(clip(serialized(copy), 11))).toBe('{"a":"[reda');
  });
});

describe("the canary set", () => {
  const shapes = new Set(["jws", "jwe"]);
  const known = canaries.filter(({ kind }) => !shapes.has(kind)).map(({ value }) => value);
  const everySpelling = canaries.flatMap(({ value, encoded }) => [value, ...encoded]);
  const inputs: Record<string, Json> = {
    "an ordinary result": { rows: everySpelling, count: 3 },
    "a capture with headers": { request: { headers: [{ name: "Cookie", value: canary("sessionCookie") }, { name: "Authorization", value: canary("authorization") }] }, body: JSON.stringify({ text: everySpelling.join(" ") }) },
    "a diagnostic line": `failed with ${everySpelling.join(" | ")}`,
  };

  test.each(Object.keys(inputs))("leaves no canary of %s in the copy", async (name) => {
    const input = inputs[name] ?? null;
    expect(leaks(JSON.stringify(input)).toSorted()).toEqual(everySpelling.toSorted());
    expect(leaks(JSON.stringify(await copied(input, [...known, canary("jws"), canary("jwe")])))).toEqual([]);
  });

  test("leaves no signed or encrypted token that no custodian knows", async () => {
    expect(leaks(JSON.stringify(await copied({ a: canary("jws"), b: `x ${canary("jwe")}` })))).toEqual([]);
  });
});

test("the input stays as it was, and the copy is another object", async () => {
  const input = { a: [{ note: secret }], cookie: "b" };
  const before = structuredClone(input);
  const copy = await copied(input, [secret]);
  expect(input).toEqual(before);
  expect(copy).not.toBe(input);
  expect(copy).toEqual({ a: [{ note: "[redacted:known]" }], cookie: "[redacted:name]" });
});

describe("the run time", () => {
  test.each<[string, Json, (string | ReadonlyArray<string>)?]>([
    ["80,000 line separators", "\u2028".repeat(80_000)],
    ["20,000 keys with equal markers", Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`Bearer x${index}`, 1]))],
    ["400,000 backslashes", "\\".repeat(400_000)],
    ["900,000 backslashes below a name of a password that has 300,000 around it", `${"\\".repeat(300_000)}"password${"\\".repeat(300_000)}":{${"\\".repeat(900_000)}`],
    ["a letter that repeats 1,000,000 times below a name of a password", `"password":{"a":"${"a".repeat(1_000_000)}`],
    ["100,000 elements without an end", "<password>".repeat(100_000)],
    ["15,000 starts of a multipart field", "content-disposition: form-data; name=".repeat(15_000)],
    ["a Basic value of 200,000 colons", `Basic ${Buffer.from(`\u00fc${":".repeat(200_000)}\u0001`, "latin1").toString("base64")}`],
    ["2,000 lines, each indented deeper", Array.from({ length: 2000 }, (_, depth) => `${" ".repeat(depth)}session:`).join("\n")],
    ["40,000 lists that never end", '"token":["a", '.repeat(40_000)],
    ["1,500,000 segments of a token", "a.".repeat(1_500_000)],
    ["a user name of 1 MiB that repeats and is known", `://${"UC".repeat(512 * 1024)}@`, "UC".repeat(512 * 1024)],
    ["a known credential of 100,000 characters in a text that repeats it", "UC".repeat(512 * 1024), "UC".repeat(50_000)],
    ["a known credential of 2 MiB and 1,000 known ones that begin like it", `see XY${"UC".repeat(1024 * 1024)} now`, [`XY${"UC".repeat(1024 * 1024)}`, ...Array.from({ length: 1000 }, (_, index) => "UC".repeat(4 + index))]],
  ])(
    "stays in proportion to the input for %s",
    async (_, value, known = secret) => {
      const before = process.cpuUsage();
      await copied(value, [known].flat());
      const { user, system } = process.cpuUsage(before);
      expect((user + system) / 1000).toBeLessThan(6000);
    },
    120_000,
  );
});

test("a text that repeats a long credential too often goes as a whole", async () => {
  expect(await copied(`see ${"UC".repeat(300_000)} now`, ["UC".repeat(5000)])).toBe("[redacted:known]");
});

test("a credential that begins inside another one goes to its end", async () => {
  expect(await copied("see XYabcdefgh12345 now", ["XYabcdefgh", "abcdefgh", "abcdefgh12345"])).toBe("see [redacted:known] now");
});

test("a long credential that repeats itself goes alone", async () => {
  expect(await copied(`see ${"UC".repeat(300_000)} now`, ["UC".repeat(300_000)])).toBe("see [redacted:known] now");
});

test.each(["", " ", "\n", "\r", "\t", "\ufeff"])("a signed token goes, whose header is short and begins with %j", async (space) => {
  expect(await copied(`see ${base64Url(`${space}{"alg":1}`)}.a.b now`)).toBe("see [redacted:shape] now");
});

describe("a named limit: a known credential stays readable", () => {
  const twice = Buffer.from(Buffer.from(secret).toString("base64")).toString("base64");

  test.each<[string, Json]>([
    ["after two steps of Base64", twice],
    ["in hexadecimal", Buffer.from(secret).toString("hex")],
    ["split over two strings", [secret.slice(0, 7), secret.slice(7)]],
    ["split by a line break", `${secret.slice(0, 7)}\n${secret.slice(7)}`],
    ["with a zero-width space inside", `${secret.slice(0, 7)}\u200b${secret.slice(7)}`],
    ["in full-width letters", secret.replace(/[!-~]/gu, (character) => String.fromCharCode(character.charCodeAt(0) + 0xfee0))],
  ])("%s", async (_, value) => {
    expect(await copied(value, [secret])).toEqual(value);
  });

  test("under 8 characters in a longer Base64 text", async () => {
    const text = Buffer.from("user=short77;abc").toString("base64");
    expect(await copied(text, ["short77"])).toBe(text);
  });
});

describe("a named limit: a credential that no custodian knows stays readable", () => {
  test.each<[string, Json]>([
    ["in a flat list of names and values", { rawHeaders: ["Cookie", "sid=abc"] }],
    ["in the middle of a line without quotes", "login failed, password: hunter2"],
    ["in a JSON object over several lines behind a header", 'Cookie: {\n  "sid": "abc"\n}'],
    ["in the cookie option of curl", "curl -b 'sid=abc' https://example.test"],
    ["in the code of a redirect without a state", "https://example.test/cb?code=abcdefgh"],
    ["in the code of a page that posts itself", '<input name="code" value="abcdefgh"/><input name="state" value="xyz"/>'],
    ["in a cookie pair of a HAR file", { cookies: [{ name: "sid", value: "abcdefgh" }] }],
    ["in a password with a slash in a URL", "postgres://user:ab/cd@example.test/x"],
    ["in a table row of names and values", [["cookie", "sid=abcdefgh"]]],
  ])("%s", async (_, value) => {
    expect(await copied(value)).toEqual(value);
  });

  test("after the first white space of a value without quotes", async () => {
    expect(await copied("user=a&password=two words")).toBe("user=a&password=[redacted:param] words");
  });
});

test.each(["user[password]", "csrf[0]", "_csrf[value]", "form[_token]", "form[token][]"])("a value under the name %s goes in a form", async (name) => {
  expect(await copied(`${name}=${"Zx81kQ7m".repeat(2)}&a=1`)).toBe(`${name}=[redacted:param]&a=1`);
});

test("credentials that begin alike go, with one length and with two", async () => {
  const values = ["samestart-one", "samestart-two", "samestart-three"];
  expect(await copied(values.map((value) => `a ${value} b`), values)).toEqual(values.map(() => "a [redacted:known] b"));
});

const addressed = (levels: number) => Array.from({ length: levels }).reduce<string>((address) => `https://example.test/?next=${encodeURIComponent(address)}`, "https://example.test/?access_token=abcd");

test.each([1, 2, 3, 4])("a credential in an address inside %d addresses goes", async (levels) => {
  expect(await copied(`see ${addressed(levels)} now`)).toBe(`see ${addressed(levels).slice(0, -"abcd".length)}[redacted:param] now`);
});

test("an address inside more addresses than are read goes as a whole", async () => {
  expect(await copied(`see ${addressed(5)} now`)).toBe("see [redacted:shape] now");
});

test.each([
  ["https://example.test/page;jsessionid=1A2B3C4D?x=1", "https://example.test/page;jsessionid=[redacted:param]"],
  ["SAMLResponse=PHNhbWw%2B&RelayState=x", "SAMLResponse=[redacted:param]&RelayState=x"],
])("a credential of a sign-in goes: %s", async (text, kept) => {
  expect(await copied(text)).toBe(kept);
});

test.each([
  ["percent signs alone", "password%3Dhunter2secret", "password%3D[redacted:param]"],
  ["entities alone", "password&#61;hunter2secret", "password&#61;[redacted:param]"],
  ["escapes alone", "password\\u003dhunter2secret", "password\\u003d[redacted:param]"],
  ["a wrapped line alone", `${"9".repeat(60)}bea\nrer hunter2secret`, `${"9".repeat(60)}bea\nrer [redacted:shape]`],
  ["the frame of a key alone", `${frame("BEGIN")} hunter2secret`, "[redacted:shape]"],
])("a credential in a text with %s goes", async (_, text, kept) => {
  expect(await copied(text)).toBe(kept);
});

test.each([300, 700, 1_100])("a credential in Base64 goes too when a text repeats the beginning of another one with %i letters", async (length) => {
  const encoded = [secret, "i".repeat(4_000), `user:${secret}x`].map((text) => Buffer.from(text).toString("base64"));
  const copy = String(await copied(encoded.join(" "), [secret, `${"i".repeat(length)}~`]));
  expect([copy.includes(encoded[0] ?? ""), copy.includes(encoded[2] ?? "")]).toEqual([false, false]);
});

test("the search for many credentials takes a time that grows with the text alone", async () => {
  const credentials = Array.from({ length: 4000 }, (_, index) => identified(`credential-number-${index}-of-many`));
  const custodian = memoryCustodian("many", credentials);
  const texts = Array.from({ length: 4000 }, (_, index) => `a text of the page with the number ${index}`);
  const found = await Effect.runPromise(Effect.forEach([...texts, "it is credential-number-3999-of-many here"], custodian.find));
  expect(found.flat()).toEqual([{ start: 6, end: 36 }]);
});

test("a credential written in escapes goes at each place of a text with thousands of them", async () => {
  const written = Array.from(secret, (letter) => `%${letter.charCodeAt(0).toString(16)}`).join("");
  const between = "%41".repeat(1500);
  expect(await copied([written, between, written, between, written].join(" "), [secret])).toBe(["[redacted:known]", between, "[redacted:known]", between, "[redacted:known]"].join(" "));
});

test("a value goes under the name of a credential, also when the same value stood under an ordinary name before", async () => {
  const body = { note: "blue-harbor-lantern", login: { password: "blue-harbor-lantern" }, last: "blue-harbor-lantern" };
  expect(await copied(body)).toEqual({ ...body, login: { password: "[redacted:name]" } });
});

test("a long word is searched in many short steps, and a credential at its end is found", async () => {
  const word = `${"a".repeat(5 * 1024 * 1024)} ${secret}`;
  const steps = [...searching([secret])(word)];
  expect([steps.length > 4, steps.at(-1)]).toEqual([true, { start: word.length - secret.length, end: word.length }]);
  const found = await Effect.runPromise(memoryCustodian("account", [identified(secret), { ...identified("4711"), isCode: true }]).find(`${word}\n4711\n47 11`));
  expect(new Set(found.map(({ end }) => end))).toEqual(new Set([word.length, word.length + 5, word.length + 11]));
});

test("a number that is a credential goes at each of its places", async () => {
  expect(await copied({ first: 4938170026, all: [4938170026, 7, 4938170026], last: 4938170026 }, ["4938170026"])).toEqual({ first: "[redacted:known]", all: ["[redacted:known]", 7, "[redacted:known]"], last: "[redacted:known]" });
});

test("thousands of credentials are read in short steps, and the beginning of each goes at the end of a cut text", () => {
  const all = Array.from({ length: 5000 }, (_, index) => `${secret}-${index}`);
  const steps = withoutBeginning(all);
  const pauses = [...steps].length;
  const cut = atOnce(withoutBeginning(all));
  const ends = [all[0], all[2048], all[4999]].map((value = "") => atOnce(cut(`Hello ${value.slice(0, -1)}` as RedactedText)));
  expect([pauses > all.length, ends.map(String)]).toEqual([true, ["Hello ", "Hello ", "Hello "]]);
});
