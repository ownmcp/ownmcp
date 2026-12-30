import { describe, expect, test } from "bun:test";
import { marker, openValues } from "../src/values.ts";

const secret = 'Zq8+rT/4vN2=xK7"pL9';

const unusual = "Zq8rT4vN2xK7pL9m";

const digits = "48213377015926";

const knowing = (...cookies: ReadonlyArray<string>) => {
  const values = openValues();
  values.learn({ Cookie: cookies.join("; ") });
  return values;
};

describe("a value in a text", () => {
  test.each([
    ["raw", secret],
    ["percent-encoded", encodeURIComponent(secret)],
    ["percent-encoded in small letters", encodeURIComponent(secret).replace(/%../gu, (written) => written.toLowerCase())],
    ["JSON-escaped", JSON.stringify(secret).slice(1, -1)],
  ])("goes in its %s form", (_, written) => {
    expect(knowing(`sid=${secret}`).inText(`https://site.test/a?t=${written}&theme=dark`)).toBe(`https://site.test/a?t=${marker}&theme=dark`);
  });

  test("leaves short and plain values where they are", () => {
    expect(knowing("theme=dark", "n=1", "layout=darkmode-everywhere").inBody('{"theme":"dark","n":1,"layout":"darkmode-everywhere"}')).toBe('{"theme":"dark","n":1,"layout":"darkmode-everywhere"}');
  });

  test("goes whole when two values overlap", () => {
    expect(knowing("a=Zq8rT4vN2xK7", "b=2xK7pL9mQ3wE").inText("Zq8rT4vN2xK7pL9mQ3wE.")).toBe(`${marker}.`);
  });

  test.each([
    ["in an address inside of an address", encodeURIComponent(encodeURIComponent(secret))],
    ["one address deeper", encodeURIComponent(encodeURIComponent(encodeURIComponent(secret)))],
  ])("goes %s", (_, written) => {
    expect(knowing(`sid=${secret}`).inText(`https://site.test/login?next=${written}&theme=dark`)).toBe(`https://site.test/login?next=${marker}&theme=dark`);
  });

  test("goes when percent and JSON escapes share it", () => {
    expect(knowing("sid=Zq8+rT/4vN2xK7pL9mQ").inText('data: {"u":"?t=Zq8%2BrT\\/4vN2xK7pL9mQ"}')).toBe(`data: {"u":"?t=${marker}"}`);
  });

  test("ends the search early in a text made to cost much", () => {
    const values = knowing(`a=${"A".repeat(4000)}B`);
    expect(values.withinBudget(() => values.inBody("A".repeat(2 ** 20)))).toBeUndefined();
    expect(values.withinBudget(() => values.inBody("words"))).toBe("words");
  });
});

describe("a value in JSON", () => {
  const inBody = (body: string, ...cookies: ReadonlyArray<string>) => knowing(...cookies).inBody(body);
  const slashed = JSON.stringify(secret).replaceAll("/", "\\/");
  const inCodes = `"${[...secret].map((one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`).join("")}"`;

  test.each([
    ["as it stands", JSON.stringify(secret)],
    ["with an escaped slash", slashed],
    ["in character codes", inCodes],
    ["percent-encoded", JSON.stringify(encodeURIComponent(secret))],
    ["percent-encoded with the signs in character codes", JSON.stringify(encodeURIComponent(secret)).replaceAll("%", "\\u0025")],
  ])("goes %s", (_, written) => {
    expect(inBody(`{ "t": ${written}, "big": 12345678901234567890, "theme":"dark" }`, `sid=${secret}`)).toBe(`{ "t": "${marker}", "big": 12345678901234567890, "theme":"dark" }`);
  });

  test("goes as a number and leaves valid JSON", () => {
    expect(inBody(`{"id":${digits},"n":[1,-2.5e3]}`, `id=${digits}`)).toBe(`{"id":"${marker}","n":[1,-2.5e3]}`);
  });

  test("goes when the cookie has quotation marks and the body has none", () => {
    expect(inBody(`{"id":"${unusual}"}`, `id="${unusual}"`)).toBe(`{"id":"${marker}"}`);
    expect(inBody('{"id":"darkmode-everywhere"}', 'session="darkmode-everywhere"')).toBe(`{"id":"${marker}"}`);
  });

  test("goes from JSON inside of a string", () => {
    const inner = JSON.stringify({ t: secret, n: digits, count: 3 });
    const cleaned = inBody(JSON.stringify({ inner: `{"n":${digits},"rest":${inner}}` }), `sid=${secret}`, `id=${digits}`);
    expect(cleaned).toBe(JSON.stringify({ inner: `{"n":"${marker}","rest":{"t":"${marker}","n":"${marker}","count":3}}` }));
  });
});
