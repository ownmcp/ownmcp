import { describe, expect, test } from "bun:test";
import type { RedactedText } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { recorded, stored, tab, withCookies, written } from "../test/feed.ts";
import { makeMarks } from "./marks.ts";
import { makeTaught, maskingOf } from "./taught.ts";

const words = written("correct-horse", "-battery");
const code = written("493", "817");
const json = { "content-type": "application/json" };

const reply = (id: string, body: unknown, address = "https://shop.example/items") => ({ id, url: address, body: JSON.stringify(body), answered: json });
const teaches = (id: string) => reply(id, { login: { password: words } });
const shows = (id: string, text: string) => reply(id, { note: `Hello ${text}.` });

const holds = ({ requests }: { readonly requests: ReadonlyArray<unknown> }, value: string) => JSON.stringify(requests).includes(value);

describe("a value that a reply teaches", () => {
  test("is masked in the next action of the same recording, and in no other recording", async () => {
    const taught = makeTaught();
    const before = await recorded({ taught }, [shows("before", words)]);
    await recorded({ taught }, [teaches("teaches")]);
    const after = await recorded({ taught }, [shows("after", words)]);
    const elsewhere = await recorded({}, [shows("elsewhere", words)]);
    expect([before, after, elsewhere].map((seen) => holds(seen, words))).toEqual([true, false, true]);
  });

  test("is masked again in an entry that was stored before, in each way it is written there", async () => {
    const taught = makeTaught();
    await recorded({ taught }, [teaches("teaches")]);
    const masked = await Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), makeMarks("s")), (again) => again({
      kind: "request",
      detail: { reference: 1, address: `https://shop.example/find?text=${encodeURIComponent(words)}`, headers: { sent: { "x-note": words } } },
      sent: { state: "absent" },
      received: { state: "complete", text: JSON.stringify({ outer: JSON.stringify({ note: words }), raw: Buffer.from(words).toString("base64"), count: 7 }) as RedactedText },
    })));
    expect(masked).toEqual({
      kind: "request",
      detail: { reference: 1, address: "https://shop.example/find?text=[redacted:known:s:1]", headers: { sent: { "x-note": "[redacted:known:s:1]" } } },
      sent: { state: "absent" },
      received: { state: "complete", text: `{"outer":"{\\"note\\":\\"[redacted:known:s:1]\\"}","raw":"[redacted:known]","count":7}` as RedactedText },
    });
  });

  test("is late until the entries of before are masked, and known from then on", async () => {
    const taught = makeTaught();
    const random = written("Zx81kQ7mP2", "vL9rTb4WnE");
    await recorded({ taught }, [reply("teaches", { password: words, accessToken: random })]);
    const late = taught.late();
    taught.settles(late);
    await recorded({ taught }, [teaches("again")]);
    expect([late.map(({ value }) => value).toSorted(), taught.late(), taught.learnt()?.credentials.length]).toEqual([[random, words].toSorted(), [], 2]);
  });

  test("leaves no text in a recording that has learned more than it can hold", async () => {
    const taught = makeTaught(words.length - 1);
    const { requests } = await recorded({ taught }, [teaches("teaches"), shows("shows", "anyone")]);
    expect(requests.map(({ received: { state } }) => state)).toEqual(["unavailable", "unavailable"]);
  });
});

describe("a one-time code", () => {
  test.each(["pin", "otp", "passcode", "verification_code", "smsCode", "2fa-code", "code"])("is masked in an address and in a body under %s, and wherever it stands beside it", async (name) => {
    const seen = await recorded({}, [reply("a", { [name]: code, note: `You wrote ${code}.` }, `https://shop.example/check?${name}=${code}`)]);
    expect([seen.requests.length, holds(seen, code)]).toEqual([1, false]);
  });

  test.each([`Your verification code is ${code}.`, `${written("493", " 817")} is no code, your PIN: ${code}`, `Ihr Bestätigungscode lautet ${code}`])("is masked where a sentence names it: %s", async (sentence) => {
    expect(holds(await recorded({}, [reply("a", { text: sentence }), shows("b", code)]), code)).toBe(false);
  });

  test.each([`window.state = {"otp":${code},`, `start({ "pin": [${code}] , go`, `const sent = { otp: ${code}, `])("is masked as a number in the text of a script: %s", async (script) => {
    const { requests } = await recorded({}, [{ id: "a", body: script, answered: { "content-type": "text/plain" } }]);
    expect([requests[0]?.received.state, holds({ requests }, code)]).toEqual(["complete", false]);
  });

  test.each([
    ["an error number", { code: 4001 }, "4001"],
    ["a word", { code: "not_found" }, "not_found"],
    ["a country", { code: "DE", phoneCode: "49" }, "49"],
    ["a count behind the word", { text: "The code has 12 lines." }, "12 lines"],
    ["an amount", { text: "Zip code area, 1.200.000 people" }, "1.200.000"],
  ])("is not seen in %s", async (_, body, shown) => {
    expect(holds(await recorded({}, [reply("a", body)]), shown)).toBe(true);
  });
});

describe("a cookie that only the site may read", () => {
  const value = written("hunter", "pass");

  test("leaves no text when its value does not fit into the memory of the recording", async () => {
    const mebibyte = 1024 * 1024;
    const fills = Array.from({ length: 7 }, (_, index) => ({ id: `${index}`, url: `https://shop.example/${"x".repeat(mebibyte)}`, until: "sent" }) as const);
    const seen = await Promise.all(["; HttpOnly", ""].map((attribute) => recorded({}, [...fills, shows("a", "anyone"), withCookies("a", { sets: [`look=${"y".repeat(1.5 * mebibyte)}${attribute}`] })])));
    expect(seen.map((one) => holds(one, "anyone"))).toEqual([false, true]);
  });

  test("is masked in a reply when another reply sets it, one that the page may read is shown", async () => {
    const seen = await Promise.all(["; HttpOnly", ""].map((attribute) => recorded({}, [shows("a", value), withCookies("a", { sets: [`look=${value}; Path=/${attribute}`] })])));
    expect(seen.map((one) => holds(one, value))).toEqual([false, true]);
  });

  test("is masked in a reply when a request sends it, one that the page may read is shown", async () => {
    const sent = (httpOnly: boolean) => ({ method: "Network.requestWillBeSentExtraInfo", params: { requestId: "a", headers: {}, associatedCookies: [{ cookie: stored("look", value, { httpOnly }), blockedReasons: [] }] }, sessionId: tab.session });
    const seen = await Promise.all([true, false].map((httpOnly) => recorded({}, [shows("a", value), sent(httpOnly)])));
    expect(seen.map((one) => holds(one, value))).toEqual([false, true]);
  });
});
