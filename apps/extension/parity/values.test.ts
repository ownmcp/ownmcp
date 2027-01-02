import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { makeCompared } from "../../../packages/browser/authoring/compared.ts";
import { isPlain as isPlainOnDesktop } from "../../../packages/browser/authoring/plain.ts";
import { isPlain } from "../src/plain.ts";
import { openValues } from "../src/values.ts";

const unusual = "Zq8rT4vN2xK7pL9m";

const digits = "48213377015926";

const cases = [
  ["Cookie", "theme=dark; n=1"],
  ["Cookie", "theme=darkmode-everywhere; layout=wide"],
  ["Cookie", "session=darkmode-everywhere"],
  ["Cookie", 'session="darkmode-everywhere"'],
  ["Cookie", "session=short"],
  ["Cookie", `id=${unusual}`],
  ["Cookie", `id="${unusual}"`],
  ["Cookie", "id=Zq8%2BrT%2F4vN2%3DxK7pL9"],
  ["Cookie", "id=Zq8%252BrT%252F4vN2%253DxK7pL9"],
  ["Cookie", `state=${unusual}.Aa11Bb22Cc33|visitor`],
  ["Cookie", "a=b+c12345678; plain=2026-12-30"],
  ["Cookie", `number=${digits}`],
  ["Cookie", "next=https://site.test/Zq8rT4vN2xK7pL9m"],
  ["Cookie", "%22sid%22%3A%22Zq8rT4vN2xK7pL9m%22"],
  ["Set-Cookie", `sid=${unusual}; Path=/; HttpOnly`],
  ["Set-Cookie", `sid=${unusual}; Max-Age=0`],
  ["Set-Cookie", `theme=dark; Path=/\nsid=${unusual}; Path=/`],
  ["Set-Cookie", `sid="${unusual}"; Expires=Wed, 30 Dec 2026 10:00:00 GMT`],
] as const;

const withoutQuotes = (value: string) => (/^".*"$/su.test(value) ? value.slice(1, -1) : value);

describe("what counts as a value", () => {
  test.each(cases)("is what the desktop recorder learns from %s: %s", async (name, value) => {
    const [values, compared] = [openValues(), makeCompared()];
    values.learn({ [name]: value });
    compared.learn({ method: name === "Cookie" ? "Network.requestWillBeSentExtraInfo" : "Network.responseReceivedExtraInfo", params: { headers: { [name]: value } }, sessionId: "session" });
    const onDesktop = ((await Effect.runPromise(compared.credentials([], [])))?.credentials ?? []).map((credential) => credential.value);
    expect(new Set(values.list())).toEqual(new Set([...onDesktop, ...onDesktop.map(withoutQuotes)]));
  });

  test.each(["dark", "1", "2026-12-30", unusual, "text/html; charset=utf-8", digits, "Wide Open", "a1b2", "über-Straße"])("reads %s as plain only where the desktop recorder does", (value) => {
    expect(isPlain(value)).toBe(isPlainOnDesktop(value));
  });
});
