import { describe, expect, test } from "bun:test";
import { memoryCustodian, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { Refused } from "../errors.ts";
import { exchange, makeFeed, navigated, recorded, recordedOn, stored, tab, withCookies, written } from "../test/feed.ts";
import { makeMarks } from "./marks.ts";
import { makeRedacted, structureOf } from "./snapshot.ts";
import { makeTaught, maskingOf, type Taught } from "./taught.ts";

const words = written("correct-horse", "-battery");
const code = written("493", "817");
const card = written("42424242", "42424242");
const entering = (payload: string, executionContextId = 7) => ({ method: "Runtime.bindingCalled", params: { name: "entered", payload, executionContextId }, sessionId: tab.session });

const typing = (value: string) => Array.from(value, (_, at) => entering(`1 ${value.slice(0, at + 1)}`));
const json = { "content-type": "application/json" };

const reply = (id: string, body: unknown, address = "https://shop.example/items") => ({ id, url: address, body: JSON.stringify(body), answered: json });
const teaches = (id: string) => reply(id, { login: { password: words } });
const shows = (id: string, text: string) => reply(id, { note: `Hello ${text}.` });

const listed = (taught: Taught, texts: ReadonlyArray<string>, marks = makeMarks("s")) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const shown = yield* makeRedacted({ required: ["accounts"], custodians: Effect.succeed([memoryCustodian("accounts", [])]), marks, taught });
      const structure = yield* structureOf({ nodes: texts.map((name) => ({ depth: 1, role: "StaticText", name })), cut: false, isDone: true, isChanging: false }, shown);
      return structure?.elements.map(({ name = "" }) => name);
    }),
  );

const masked = (taught: Taught, text: string, state: "complete" | "cut" = "complete", marks = makeMarks("s")) =>
  Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), marks), (mask) => mask({ kind: "request", detail: {}, received: { state, text: text as RedactedText } })));

const textOf = (entry: { readonly received?: object }) => String(Reflect.get(entry.received ?? {}, "text"));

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

  const quoted = written("Tr0ub", 'adour & "three"');
  const wrapped = Buffer.from(`${"-".repeat(40)}${words}${"-".repeat(40)}`).toString("base64").replace(/.{64}/gu, "$&\n");

  test.each([
    ["a body in a body in a body", words, JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ c: JSON.stringify(words) }) }) })],
    ["base64 on several lines", words, JSON.stringify({ file: wrapped })],
    ["the entities of a page", quoted, JSON.stringify({ html: quoted.replaceAll("&", "&amp;").replaceAll('"', "&quot;") }).replaceAll("&", "\\u0026")],
    ["an address in a body", quoted, JSON.stringify({ next: `/find?text=${encodeURIComponent(encodeURIComponent(quoted))}` })],
    ["a number", code, `{"count":${code}}`],
    ["a code of four digits", written("60", "41"), `{"count":[1,${written("60", "41")}]}`],
  ])("is found in a stored entry as %s", async (_, value, text) => {
    const mask = await Effect.runPromise(maskingOf([{ value, identified: true, ...(value.length < 8 ? { isCode: true as const } : {}) }], makeMarks("s")));
    const stored = (body: string) => ({ kind: "request", detail: {}, received: { state: "complete", text: body as RedactedText } }) as const;
    const other = stored('{"note":"Hello anyone."}');
    const masked = await Effect.runPromise(mask(stored(text)));
    expect([JSON.stringify(masked).includes("[redacted:known"), await Effect.runPromise(mask(other))]).toEqual([true, other]);
  });

  test.each([
    ["in its own letters", words, (text: string) => text],
    ["as the beginning of a long one", words.repeat(60), (text: string) => text],
    ["in an address", quoted, (text: string) => encodeURIComponent(encodeURIComponent(text))],
    ["as a text in a text", quoted, (text: string) => JSON.stringify(JSON.stringify(text)).slice(3, -3)],
    ["in the entities of a page", quoted, (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;")],
    ["in base64", words, (text: string) => Buffer.from(text).toString("base64")],
    ["as escapes in an address", quoted, (text: string) => encodeURIComponent(text.replace(/[&"]/gu, (sign) => `\\u00${sign.charCodeAt(0).toString(16)}`))],
  ])("leaves no beginning at the end of a stored text that was cut: %s", async (_, value, spelled) => {
    const mask = await Effect.runPromise(maskingOf([{ value: code, identified: true }, { value, identified: true }], makeMarks("s")));
    const [before, secret] = ["Hello anyone. ".repeat(3_000), spelled(value)];
    const shown = async (state: "cut" | "complete" | "outline", length: number, end = ""): Promise<string> => {
      const { received } = await Effect.runPromise(mask({ kind: "request", detail: {}, received: { state, text: `${before}${secret.slice(0, length)}${end}` as RedactedText } }));
      return received !== undefined && "text" in received ? received.text : "";
    };
    const ends = await Promise.all([3, 4, Math.floor(secret.length / 2), secret.length - 1].map((length) => shown("cut", length)));
    expect(ends.map((text) => [before.startsWith(text), text.length > 0])).toEqual(ends.map(() => [true, true]));
    expect((await shown("cut", secret.length)).replace(/\[redacted:known(?::s:1)?\]$/u, "")).toBe(before);
    expect(await shown("complete", 4)).toBe(`${before}${secret.slice(0, 4)}`);
    const outline = await shown("outline", 4, "[cut]");
    expect([before.startsWith(outline.slice(0, -5)), outline.length > 5, outline.slice(-5)]).toEqual([true, true, "[cut]"]);
    expect(await Promise.all([4, 9].map((length) => shown("outline", length)))).toEqual([4, 9].map((length) => `${before}${secret.slice(0, length)}`));
  });

  test.each([
    [written("60", "41"), ["text"]],
    [written("604", "127"), []],
    [written("Winter", "garten42"), []],
  ])("is masked in a stored entry when a person types it later: %s", async (value, shown) => {
    const taught = makeTaught();
    await recorded({ taught }, typing(value));
    const places = { whole: value, address: `https://shop.example/check/${value}?again=${value}`, text: `Use ${value}, please.` };
    const { detail } = await Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), makeMarks("s")), (mask) => mask({ kind: "request", detail: places })));
    expect(Object.entries(detail as typeof places).flatMap(([name, text]) => (text.includes(value) ? [name] : []))).toEqual(shown);
  });

  const [pin, longer] = [written("48", "39"), written("4839", "201748")];

  test.each([
    ["in another field", [entering(`1 ${pin}`), entering(`2 ${longer}`)], [pin, longer]],
    ["in another field that was filled before", [entering(`2 ${longer}`), entering(`1 ${pin}`)], [longer, pin]],
    ["in the same field of the next page", [entering(`1 ${pin}`), entering(`1 ${longer}`, 8)], [pin, longer]],
    ["after the person left the field", [entering(`1 ${pin}`), entering(`1!${pin}`), entering(`1 ${longer}`)], [pin, longer]],
    ["before the person took a part of it away and left the field", [entering(`1 ${longer}`), entering(`1!${pin}`)], [longer, pin]],
    ["on the way to the whole text", [entering(`1 ${pin}`), entering(`1 ${longer}`), entering(`1 ${pin}`)], [longer]],
  ] as const)("is known beside a longer one that begins with it, typed %s", async (_, events, known) => {
    const taught = makeTaught();
    await recorded({ taught }, [...events]);
    expect(taught.late().map(({ value }) => value)).toEqual([...known]);
  });

  test("could be in a field that the page keeps closed, so no text is shown", async () => {
    const taught = makeTaught();
    await recorded({ taught }, [entering("")]);
    expect([taught.isLost(), taught.learnt()]).toEqual([true, undefined]);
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

  test("is read once, in short steps, also among thousands of others", async () => {
    const taught = makeTaught();
    const all = Array.from({ length: 5_000 }, (_, index) => `${words}-${index}`);
    const turnsIn = async <A>(work: () => Promise<A>) => {
      let [turns, isOpen] = [0, true];
      const turn = () => {
        turns += 1;
        if (isOpen) setImmediate(turn);
      };
      setImmediate(turn);
      const done = await work();
      isOpen = false;
      return { done, turns };
    };
    const teach = (values: ReadonlyArray<string>) => taught.add({ credentials: values.map((value) => ({ value, identified: true })), isNamed: () => true });
    teach(all);
    const late = taught.late();
    const [first, second] = [await turnsIn(() => listed(taught, [`Hello ${all[0]}`])), await turnsIn(() => listed(taught, [`Hello ${all[4_999]}`]))];
    teach([code]);
    const masking = await turnsIn(() => Effect.runPromise(maskingOf(late, makeMarks("s"))));
    expect([first.done, second.done, await listed(taught, [code]), first.turns >= 5, second.turns <= 3, masking.turns >= 6]).toEqual([["Hello [redacted:known:s:1]"], ["Hello [redacted:known:s:1]"], ["[redacted:known:s:1]"], true, true, true]);
  });

  test("is known after an action whose cookies Chrome did not list, and no text is shown until Chrome lists them again", async () => {
    const taught = makeTaught();
    const unread = await Effect.runPromise(
      Effect.gen(function* () {
        const feed = yield* makeFeed();
        feed.replies.set("Storage.getCookies undefined", Effect.fail(new Refused({ method: "Storage.getCookies", detail: "" })));
        feed.answer("teaches", teaches("teaches").body);
        return yield* recordedOn(feed, { taught }, () => feed.publish(exchange(teaches("teaches"))));
      }),
    );
    expect([holds(unread, words), taught.learnt(), taught.late().map(({ value }) => value)]).toEqual([false, undefined, [words]]);
    const after = await recorded({ taught }, [shows("after", words)]);
    expect([JSON.stringify(after).includes("Hello [redacted:known:s:1]."), taught.learnt()?.credentials.length]).toEqual([true, 1]);
  });

  test.each([
    ["an action had more values than it can hold", (taught: Taught) => taught.misses()],
    ["a typed text was not heard", (taught: Taught) => taught.entered.misses()(false)],
  ])("keeps the names in each later recording, no value, and calls it lost after %s", async (_, misses) => {
    const taught = makeTaught();
    misses(taught);
    const { requests, observed } = await recorded({ taught }, [shows("shows", "anyone")]);
    expect(requests.map(({ address, received }) => [address, received.state, textOf({ received }).replace(/:[a-z]{5}:/u, ":")])).toEqual([["https://shop.example/[path:1]" as RedactedText, "outline", '{"note":"[value:2]"}']]);
    expect([observed?.closed, taught.learnt(), await listed(taught, ["anyone"])]).toEqual(["lost", undefined, undefined]);
  });

  test("is unknown for good after an action that had more to compare than it can hold", async () => {
    const taught = makeTaught();
    await recorded({ taught }, [{ method: "Network.webSocketFrameSent", params: { requestId: "ws", response: { opcode: 1, payloadData: "a word ".repeat(1_300_000) } }, sessionId: tab.session }]);
    await recorded({ taught }, [shows("after", "anyone")]);
    expect(taught.learnt()).toBeUndefined();
  });

  test("could be missing when the next page cannot tell what the person types, so the recording is lost", async () => {
    const closed = async (isRefused: boolean) => {
      const taken = await Effect.runPromise(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          return yield* recordedOn(feed, { navigates: true }, () =>
            Effect.suspend(() => {
              if (isRefused) feed.replies.set(`Runtime.addBinding ${tab.session}`, Effect.fail(new Refused({ method: "Runtime.addBinding", detail: "" })));
              return feed.publish([navigated("next")]);
            }),
          );
        }),
      );
      return taken.receipt.closed;
    };
    expect([await closed(false), await closed(true)]).toEqual(["ended", "lost"]);
  });

  test("leaves no text in a recording that has learned more than it can hold", async () => {
    const taught = makeTaught(words.length - 1);
    const { requests } = await recorded({ taught }, [teaches("teaches"), shows("shows", "anyone")]);
    expect(requests.map(({ received: { state } }) => state)).toEqual(["outline", "outline"]);
    expect([holds({ requests }, words), holds({ requests }, "anyone")]).toEqual([false, false]);
  });
});

describe("a one-time code", () => {
  test.each(["pin", "otp", "passcode", "verification_code", "smsCode", "2fa-code", "code", "totp", "mfa_code", "one_time_code", "loginCode", "confirmation_code", "backup-code", "recovery_code", "auth_code", "authorizationCode", "card-auth-code", "authentication_code"])("is masked in an address and in a body under %s, and wherever it stands beside it", async (name) => {
    const short = written("60", "41");
    const seen = await Promise.all([code, short].map((value) => recorded({}, [reply("a", { [name]: value, again: value, ...(value === code ? { note: `You wrote ${value}.` } : {}) }, `https://shop.example/check?${name}=${value}`)])));
    expect([seen.map(({ requests }) => requests.length), seen.map((one, at) => holds(one, at === 0 ? code : short))]).toEqual([[1, 1], [false, false]]);
  });

  test.each([`Your verification code is ${code}.`, `${written("493", " 817")} is no code, your PIN is ${code}`, `Ihr Bestätigungscode lautet ${code}`, `Your TAN ${code}`, `The gate code ${code}`, `Scan the QR code or enter ${code}`])("is masked in a sentence that names it, and nowhere else: %s", async (sentence) => {
    const { requests } = await recorded({}, [reply("a", { text: sentence }), shows("b", code)]);
    expect(requests.map((request) => holds({ requests: [request] }, code))).toEqual([false, true]);
  });

  test.each([
    ["cvv", "123", true],
    ["CVC", "1234", true],
    ["card[cvc]", "123", true],
    ["tan", "4938", true],
    ["tan", "49381702", true],
    ["tan", "493", false],
    ["cvv", "12345", false],
    ["tangent", "49381", false],
    ["cvv_result", "123", false],
    ["cardPostalCode", "5206", false],
    ["card_country_code", "276", false],
    ["author_code", "276", false],
    ...["cvv2", "cvc2", "cc-csc", "csc", "security_code", "CardAuthCode", "cardCvc", "cvv_code", "auth_code", "authorizationCode", "card_check_code"].map((name) => [name, "123", true] as const),
    ...["card_number", "cardNumber", "cc-number", "cc_number", "card_no", "pan", "card[number]", "payment[credit_card][number]"].map((name) => [name, card, true] as const),
    ["card_number", `${card.slice(0, -1)}1`, false],
    ["card_number", card.slice(0, 12), false],
    ["number", card, false],
    ["order[number]", card, false],
    ["order_number", card, false],
  ])("under the name %s is masked at its place alone: %s", async (name, value, isMasked) => {
    const { requests } = await recorded({}, [
      { ...reply("a", { form: { [name]: value }, count: { [name]: Number(value) } }, `https://shop.example/pay?${name}=${value}`), method: "POST", sent: JSON.stringify({ [name]: value }) },
      reply("b", { total: value, left: Number(value) }),
    ]);
    expect(requests.map((request) => holds({ requests: [{ address: request.address, sent: request.sent, received: request.received }] }, value))).toEqual([!isMasked, true]);
    expect((JSON.stringify(requests[0]).match(new RegExp(`(?<!\\d)${value}(?!\\d)`, "gu")) ?? []).length).toBe(isMasked ? 0 : 4);
  });

  test("stays a number under the plain name code, and is masked as a number once it is known as a secret", async () => {
    const number = written("400", "01");
    const uses = { ...reply("uses", { code: Number(number) }), method: "POST", sent: JSON.stringify({ code: Number(number) }) };
    const shown = async (before: Parameters<typeof recorded>[1]) => {
      const taught = makeTaught();
      await recorded({ taught }, before);
      const use = (await recorded({ taught }, [uses])).requests.at(-1);
      return [use?.sent, use?.received].map((body) => JSON.stringify(body).includes(number));
    };
    expect([await shown([]), await shown(typing(number)), await shown([reply("teaches", { otp: number })])]).toEqual([[true, true], [false, false], [false, false]]);
  });

  test.each([`window.state = {"otp":${code},`, `start({ "pin": [${code}] , go`, `const sent = { otp: ${code}, `])("is masked as a number in the text of a script: %s", async (script) => {
    const { requests } = await recorded({}, [{ id: "a", body: script, answered: { "content-type": "text/plain" } }]);
    expect([requests[0]?.received.state, holds({ requests }, code)]).toEqual(["complete", false]);
  });

  test.each(["postcode", "postal_code", "zip-code", "barcode", "qr_code", "product_code", "HS code", "country code", "areaCode", "error code", "status_code"])("is not seen behind the word %s, and a value that an assistant typed there keeps its number", async (word) => {
    const places = [reply("a", { text: `The ${word} ${code}` }), { ...reply("b", {}, `https://shop.example/find?${word.replace(" ", "_")}=${code}&city=Aachen`) }];
    const [read, typed] = [await recorded({}, places), await recorded({ typed: [code] }, places)];
    expect(read.requests.map((request) => holds({ requests: [request] }, code))).toEqual([true, true]);
    expect(typed.requests[1]?.address).toBe(`https://shop.example/find?${word.replace(" ", "_")}=[typed:1]&city=Aachen` as RedactedText);
  });

  test.each([
    ...["cf-turnstile-response", "g-recaptcha-response", "h-captcha-response", "captchaResponse", "accessKey", "access_key", "hmac"].map((name) => [name, true] as const),
    ...["page_token", "address_session_token", "response"].map((name) => [name, false] as const),
  ])("is no other than the long value under %s: %p", async (name, isMasked) => {
    const value = written("harbor-lantern", "-violet");
    const { requests } = await recorded({}, [{ ...reply("a", {}, `https://shop.example/items?${name}=${value}`), method: "POST", sent: JSON.stringify({ [name]: value }) }]);
    expect(holds({ requests }, value)).toBe(!isMasked);
  });

  test.each(["pin", "otp", "totp", "passcode"])("with letters in it is masked by the name %s alone", async (name) => {
    const { requests } = await recorded({}, [reply("a", { [name]: "harbor lights" })]);
    expect(holds({ requests }, "harbor lights")).toBe(false);
  });

  test.each(["token", "otp", "app_otp", "userOtpCode", "code"])("of six digits is masked by the name %s alone, and no number under the plain name value", async (name) => {
    const seen = async (field: string) => holds(await recorded({}, [{ ...reply("a", { done: true }), method: "POST", sent: JSON.stringify({ [field]: code }) }]), code);
    expect([await seen(name), await seen("value"), await seen("footprint")]).toEqual([false, true, true]);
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

test.each([
  ["card", 80_000],
  ["captcha", 300_000],
  ["autho", 300_000],
])("a name made of %s again and again takes no longer than its length", async (part, length) => {
  const name = part.repeat(length / part.length);
  const begun = performance.now();
  const { requests } = await recorded({}, [reply("a", { [name]: "1234" }, `https://shop.example/items?${name}=1234`)]);
  expect([requests[0]?.address?.endsWith("=1234"), requests[0]?.received.state, performance.now() - begun < 1_000]).toEqual([true, "complete", true]);
});

describe("a code or password that a person typed", () => {
  const device = written("WDJB", "MJHT");
  const password = written("Winter", "garten42");

  test.each([
    [code, [`${code.slice(0, 3)} ${code.slice(3)}`, `${code.slice(0, 3)}-${code.slice(3)}`, `${code.slice(0, 3)}\u00a0${code.slice(3)}`, [...code].join(" "), code]],
    [device, [`${device.slice(0, 4)}-${device.slice(4)}`, device]],
    [`${device.slice(0, 4)}-${device.slice(4)}`, [device, `${device.slice(0, 4)} ${device.slice(4)}`]],
    [`${password} `, [password]],
  ])("as %j is masked in each way it is written: before, in the same action, later and in the list of the page", async (typed, ways) => {
    const taught = makeTaught();
    const other = `harbor ${code.slice(0, 3)} ${code.slice(3, 5)} apples`;
    const body = { ways, text: ways.map((way) => `Use ${way}, please.`), other };
    const before = textOf(await recorded({ taught }, typing(typed)).then(() => masked(taught, JSON.stringify(body))));
    const during = await recorded({}, [...typing(typed), reply("a", body, `https://shop.example/find?text=${encodeURIComponent(ways[0] ?? "")}`)]);
    const after = await recorded({ taught }, [reply("a", body)]);
    const list = await listed(taught, [...ways, other]);
    for (const seen of [before, JSON.stringify(during.requests), JSON.stringify(after.requests), JSON.stringify(list)]) expect([ways.filter((way) => seen.includes(way) || seen.includes(encodeURIComponent(way))), seen.includes(other)]).toEqual([[], true]);
  });

  test("has one mark in its own action, in an earlier entry, in a later action, in the list and in each of its elements", async () => {
    for (const typed of [code, password]) {
      const [taught, marks] = [makeTaught(), makeMarks("s")];
      const during = await recorded({ taught, marks }, [...typing(typed), { ...reply("a", { again: typed }), method: "POST", sent: JSON.stringify({ answer: typed }) }]);
      const grouped = typed === code ? `${code.slice(0, 3)} ${code.slice(3)}` : typed;
      const before = await masked(taught, JSON.stringify({ shown: grouped }), "complete", marks);
      const after = await recorded({ taught, marks }, [reply("b", { answer: grouped })]);
      const list = await listed(taught, [typed, ...(typed === code ? typed : [])], marks);
      expect([...new Set(JSON.stringify([during.requests, before, after.requests, list]).match(/\[redacted:[^\]]*\]/gu))]).toEqual(["[redacted:known:s:1]"]);
    }
  });

  test.each([
    ["each digit", [...code]],
    ["each digit beside its name", [...code].flatMap((digit, at) => [`Digit ${at + 1}`, digit])],
    ["each digit and a hyphen in the middle", [...code.slice(0, 3), "-", ...code.slice(3)]],
    ["each digit and a bullet in the middle", [...code.slice(0, 3), "\u2022", ...code.slice(3)]],
  ])("stands in no list of a page that shows it in several elements: %s", async (_, texts) => {
    const taught = makeTaught();
    await recorded({ taught }, typing(code));
    const list = await listed(taught, ["Enter the code", ...texts, "Page", "1", "2", "3"]);
    expect(list?.filter((name) => /^\d$/u.test(name))).toEqual(["1", "2", "3"]);
    expect(list?.filter((name) => name.startsWith("[redacted:known"))).toHaveLength(code.length);
  });

  test.each([
    ["two halves", 3],
    ["three pairs", 2],
  ])("is masked in a list and in a reply that hold it in %s, and a part of it alone is left", async (_, size) => {
    const taught = makeTaught();
    await recorded({ taught }, typing(code));
    const parts = code.match(new RegExp(`.{${size}}`, "gu")) ?? [];
    const { requests } = await recorded({ taught }, [reply("a", { shown: parts, other: ["x", parts.at(-1)] })]);
    const left = (texts: ReadonlyArray<string>) => texts.map((text) => (text.startsWith("[redacted:known") ? "mask" : text));
    const { shown, other } = JSON.parse(textOf(requests[0] ?? {})) as { readonly shown: ReadonlyArray<string>; readonly other: ReadonlyArray<string> };
    expect([left((await listed(taught, ["Code", ...parts, "Next"])) ?? []), left(shown), other]).toEqual([["Code", ...parts.map(() => "mask"), "Next"], parts.map(() => "mask"), ["x", parts.at(-1) ?? ""]]);
  });

  test.each([" - ", " \u2013 ", "  ", ".", "\u00b7"])("is masked in one text with %p between its halves", async (between) => {
    const taught = makeTaught();
    await recorded({ taught }, typing(code));
    const [shown = ""] = (await listed(taught, [`Use ${code.slice(0, 3)}${between}${code.slice(3)}, please.`])) ?? [];
    expect(shown).toMatch(/^Use \[redacted:known[^\]]*\], please\.$/u);
  });

  test("leaves the numbers of a sentence that together have its digits", async () => {
    const taught = makeTaught();
    const sentence = `Seats ${code.match(/../gu)?.join(", ")} are free.`;
    const { requests } = await recorded({ taught }, [...typing(code), reply("a", { note: sentence })]);
    expect([textOf(requests[0] ?? {}), await listed(taught, [sentence])]).toEqual([JSON.stringify({ note: sentence }), [sentence]]);
  });

  test.each([
    ["a counter before it", `2${code}`],
    ["a counter after it", `${code}0`],
    ["its repetition", `${code}${code}`],
  ])("in one field per digit is masked alone when the fields of one row hold %s", async (_, row) => {
    const taught = makeTaught();
    const { requests } = await recorded({ taught }, [entering(`1#${row}`), reply("a", { value: code })]);
    expect([textOf(requests[0] ?? {}).includes(code), ...((await listed(taught, [`Saved: ${code}`])) ?? [])]).toEqual([false, expect.stringMatching(/^Saved: \[redacted:known[^\]]*\]$/u)]);
  });

  test("of four digits leaves the prices, versions and single numbers with its digits", async () => {
    const taught = makeTaught();
    await recorded({ taught }, typing(written("10", "00")));
    const shown = ["10.00", "1.000", "1.0.0.0", "10.00 €", "10", "00"];
    const { requests } = await recorded({ taught }, [{ ...reply("a", shown), url: "https://shop.example/items?from=10&to=00" }]);
    expect([textOf(requests[0] ?? {}), await listed(taught, shown), textOf(await masked(taught, JSON.stringify(shown))), String(requests[0]?.address)]).toEqual([JSON.stringify(shown), shown, JSON.stringify(shown), "https://shop.example/items?from=10&to=00"]);
  });

  test.each([
    ["a code in two halves", code, [code.slice(0, 3), code.slice(3)]],
    ["a code in three pairs", code, code.match(/../gu) ?? []],
    ["a card number in four groups", card, card.match(/.{4}/gu) ?? []],
  ])("is masked where a form and an address carry %s, and the fields beside it stay", async (_, typed, parts) => {
    const fields = [["CCpart0", "817"], ["month", "04"], ...parts.map((part, at) => [`CCpart${at + 1}`, part]), ["year", "31"]];
    const form = fields.map(([name, value]) => `${name}=${value}`).join("&");
    const { requests } = await recorded({}, [...typing(typed), { ...reply("a", {}, `https://shop.example/pay?${form}#a`), method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: form }]);
    const left = `CCpart0=817&month=04&${parts.map((__, at) => `CCpart${at + 1}=mask`).join("&")}&year=31`;
    const sent = requests[0]?.sent;
    expect([String(requests[0]?.address), sent !== undefined && "text" in sent ? String(sent.text) : ""].map((text) => text.replaceAll(/\[redacted:known[^\]]*\]/gu, "mask"))).toEqual([`https://shop.example/pay?${left}#a`, left]);
  });

  test("of four digits in groups is masked where it is the whole value, and left in a sentence", async () => {
    const taught = makeTaught();
    await recorded({ taught }, typing(written("60", "41")));
    expect(JSON.parse(textOf(await masked(taught, JSON.stringify(["60 41", "Gate 60 41, please."]))))).toEqual([expect.stringContaining("redacted:known"), "Gate 60 41, please."]);
  });

  test("leaves the numbers of other rows that hold a part of it", async () => {
    const taught = makeTaught();
    const digits = Array.from(code, Number);
    const other = { pages: [1, 2, 3, 4, 5], stars: { one: 1, two: 2, three: 3, four: 4 }, part: digits.slice(0, 5), name: "x", mixed: [...digits.slice(0, 4), ...digits.slice(4).toReversed()] };
    const { requests } = await recorded({ taught }, [...typing(written("Sommer", "1234")), ...typing(code), reply("a", other)]);
    const shown = [...code.slice(0, 5), "x", "1", "2", "3", "4"];
    expect([textOf(requests[0] ?? {}), await listed(taught, shown)]).toEqual([JSON.stringify(other), shown]);
  });
});

describe("the end of a stored text that was cut", () => {
  test("is read once when it holds nothing but backslashes", async () => {
    const taught = makeTaught();
    await recorded({ taught }, [reply("a", { accessToken: words.repeat(4_000) })]);
    const begun = performance.now();
    await masked(taught, `${"\\".repeat(60_000)}!`, "cut");
    expect(performance.now() - begun).toBeLessThan(1_000);
  });

  const before = "Hello anyone. ".repeat(3_000);

  test("stays as it is when no later value begins there, whatever their number and length", async () => {
    const taught = makeTaught();
    for (const length of [1_500, 1_500, 90_000]) await recorded({ taught }, [reply("a", { accessToken: `${taught.late().length}${words.repeat(length / words.length)}`.slice(0, length) })]);
    const entry = { kind: "request", detail: {}, received: { state: "cut", text: before as RedactedText } } as const;
    expect(taught.late()).toHaveLength(3);
    expect(await Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), makeMarks("s")), (mask) => mask(entry)))).toBe(entry);
  });

  test.each([
    ["in groups", `${code.slice(0, 3)} ${code.slice(3, 5)}`],
    ["before a hyphen", `${code.slice(0, 3)}-`],
    ["before two blanks", `${code.slice(0, 3)}  `],
    ["in a list of its digits", Array.from(code.slice(0, 5)).join('","')],
  ])("keeps no first half of a code %s", async (_, half) => {
    const taught = makeTaught();
    await recorded({ taught }, typing(code));
    expect(textOf(await masked(taught, `${before}${half}`, "cut"))).toBe(before);
  });
});

describe("a header without a value of its own", () => {
  test.each(["null", "undefined"])("masks no %s of a later action", async (word) => {
    const taught = makeTaught();
    const sends = await recorded({ taught }, [{ ...reply("a", { ok: true }), headers: { authorization: `Bearer ${word}` } }]);
    const { requests } = await recorded({ taught }, [reply("b", { user: null, note: `${word}able ${word}` })]);
    expect([holds(sends, `Bearer ${word}`), textOf(requests[0] ?? {})]).toEqual([false, JSON.stringify({ user: null, note: `${word}able ${word}` })]);
  });
});

describe("a card number", () => {
  const spaced = card.replace(/\d{4}(?=\d)/gu, "$& ");

  test("is masked under the number of a card, as text, as a number and with separators, and shown under another number", async () => {
    const seen = async (body: object) => holds(await recorded({}, [reply("a", body)]), card.slice(-4));
    const masked = [{ card: { number: card } }, { payment_card: { number: Number(card) } }, { credit_card: [{ number: spaced }] }, { creditCard: { number: spaced.replaceAll(" ", "-") } }];
    expect(await Promise.all(masked.map(seen))).toEqual([false, false, false, false]);
    expect(await Promise.all([{ order: { number: card } }, { card: { total: card } }].map(seen))).toEqual([true, true]);
  });

  const amex = written("3782", "822463", "10005");

  test.each([
    ["with spaces", spaced, [card, spaced, spaced.replaceAll(" ", "-")]],
    ["without spaces", card, [card, spaced, spaced.replaceAll(" ", "-")]],
    ["of fifteen digits", amex, [amex, `${amex.slice(0, 4)} ${amex.slice(4, 10)} ${amex.slice(10)}`]],
  ])("that a person types %s is masked in each way it is written, in the same action, in a later one and in an earlier one", async (_, typed, ways) => {
    const taught = makeTaught();
    const shown = (id: string) => ways.map((way, at) => reply(`${id}${at}`, { total: way, text: `Paid with ${way}.`, count: /^\d+$/u.test(way) ? Number(way) : 0 }, `https://shop.example/pay/${encodeURIComponent(way)}?x=${encodeURIComponent(way)}`));
    const before = await recorded({ taught }, shown("before"));
    const [during, after] = [await recorded({ taught }, [...typing(typed), ...shown("during")]), await recorded({ taught }, shown("after"))];
    const mask = await Effect.runPromise(maskingOf(taught.late(), makeMarks("s")));
    const again = await Promise.all(before.requests.map(({ received, ...detail }) => Effect.runPromise(mask({ kind: "request", detail, received }))));
    const held = (seen: unknown) => ways.some((way) => [way, encodeURIComponent(way)].some((form) => JSON.stringify(seen).includes(form)));
    expect([before.requests, during.requests, after.requests, again].map(held)).toEqual([true, false, false, false]);
  });

  test("leaves the texts of a frame out when Chrome does not say what is typed there", async () => {
    const closed = async (isRefused: boolean) =>
      (await Effect.runPromise(
        Effect.gen(function* () {
          const feed = yield* makeFeed();
          if (isRefused) feed.replies.set("Runtime.addBinding f", Effect.fail(new Refused({ method: "Runtime.addBinding", detail: "" })));
          return yield* recordedOn(feed, {}, () => feed.publish([{ method: "Target.attachedToTarget", params: { sessionId: "f", waitingForDebugger: true, targetInfo: { type: "iframe", targetId: "target of f" } }, sessionId: tab.session }]));
        }),
      )).receipt.closed;
    expect([await closed(false), await closed(true)]).toEqual(["ended", "lost"]);
  });
});

describe("the first digits of a card number that a person types", () => {
  test("are masked with and without the spaces in the same action", async () => {
    const first = card.slice(0, 6);
    const typed = `${first.slice(0, 4)} ${first.slice(4)}`;
    const seen = await recorded({}, [...typing(typed), reply("a", { shown: typed, left: first }, `https://shop.example/kind?first=${first}&shown=${encodeURIComponent(typed)}`)]);
    expect([first, typed, encodeURIComponent(typed)].filter((text) => holds(seen, text))).toEqual([]);
  });
});

describe("a value of a few characters under the name of a code", () => {
  const address = "https://shop.example/ada/issues?page=1&per_page=10";
  const list = { items: [{ id: 101, title: "Eleven notes", at: "2027-01-02T11:10:00Z" }, { id: 112, title: "Plan for 2027", at: "2027-01-01T10:00:00Z" }], note: "1. Since 2027, each of 2027 people wrote 12027 words." };

  test.each(["1", "101", "2027"])("leaves the numbers of other texts: %s", async (pin) => {
    const taught = makeTaught();
    const [before] = (await recorded({ taught }, [reply("before", list, address)])).requests;
    const learnt = await recorded({ taught }, [reply("teaches", { done: true }, `https://shop.example/check?pin=${pin}`), reply("after", list, address)]);
    const again = await Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), makeMarks("s")), (mask) => mask({ kind: "request", detail: before, ...(before === undefined ? {} : { received: before.received }) })));
    expect([holds(learnt, `pin=${pin}`), learnt.requests.at(-1)?.received, again.received]).toEqual([pin.length < 4, before?.received, before?.received]);
  });

  test("is masked where it is the whole value, and one of six characters also as a word of a text", async () => {
    const [short, long] = [written("60", "41"), written("604", "127")];
    const places = (code: string) => ({ whole: code, number: Number(code), list: [1, Number(code)], next: `/verify/${code}?again=${code}`, script: `start({"a":${code}, "b":1})`, loose: `start([${code}, b])`, text: `Use ${code}, please.`, longer: `9${code}9` });
    const shownFor = async (code: string) => {
      const { requests } = await recorded({}, [reply("teaches", { otp: code }), reply("shows", places(code))]);
      const { received } = requests.at(-1) ?? {};
      return Object.entries(JSON.parse(received !== undefined && "text" in received ? received.text : "{}") as object).flatMap(([name, value]) => (JSON.stringify(value).includes(code) ? [name] : []));
    };
    expect([await shownFor(short), await shownFor(long)]).toEqual([["text", "longer"], ["longer"]]);
  });

  test("has the same mark wherever it is masked", async () => {
    const pin = written("48", "29");
    const { requests } = await recorded({}, [reply("a", { otp: pin, again: pin }, `https://shop.example/check?pin=${pin}`)]);
    expect([...new Set(JSON.stringify(requests).match(/\[redacted:[^\]]*\]/gu)?.map((mark) => mark.replace(/redacted:[a-z]+/u, "redacted")))]).toHaveLength(1);
    expect(JSON.stringify(requests)).toMatch(/\[redacted:[a-z]+:[^\]]+:1\]/u);
  });
});

describe("a cookie that only the site may read", () => {
  const value = written("hunter", "pass");

  const sends = (httpOnly: boolean, held = value) => ({ method: "Network.requestWillBeSentExtraInfo", params: { requestId: "a", headers: {}, associatedCookies: [{ cookie: stored("look", held, { httpOnly }), blockedReasons: [] }] }, sessionId: tab.session });

  test("leaves no text when its value does not fit into the memory of the recording", async () => {
    const mebibyte = 1024 * 1024;
    const fills = Array.from({ length: 7 }, (_, index) => ({ id: `${index}`, url: `https://shop.example/${"x".repeat(mebibyte)}`, until: "sent" }) as const);
    const seen = await Promise.all([true, false].map((httpOnly) => recorded({}, [...fills, shows("a", "anyone"), sends(httpOnly, "y".repeat(1.5 * mebibyte))])));
    expect(seen.map((one) => holds(one, "anyone"))).toEqual([false, true]);
  });

  test("is masked in a reply when another reply sets it, one that the page may read is shown", async () => {
    const seen = await Promise.all(["; HttpOnly", ""].map((attribute) => recorded({}, [shows("a", value), withCookies("a", { sets: [`look=${value}; Path=/${attribute}`] })])));
    expect(seen.map((one) => holds(one, value))).toEqual([false, true]);
  });

  test("has the same mark in an address, in a reply and in an entry of before", async () => {
    const [taught, marks] = [makeTaught(), makeMarks("s")];
    const seen = await recorded({ taught, marks }, [reply("a", { login: value }, `https://shop.example/${value}/issues`), sends(true)]);
    const again = await Effect.runPromise(Effect.flatMap(maskingOf(taught.late(), marks), (mask) => mask({ kind: "request", detail: { address: `https://shop.example/${value}` } })));
    expect(JSON.stringify([seen.requests, again]).match(/\[redacted:[^\]]*\]/gu)).toEqual(["[redacted:known:s:1]", "[redacted:known:s:1]", "[redacted:known:s:1]"]);
  });

  test("is masked in a reply when a request sends it, one that the page may read is shown", async () => {
    const seen = await Promise.all([true, false].map((httpOnly) => recorded({}, [shows("a", value), sends(httpOnly)])));
    expect(seen.map((one) => holds(one, value))).toEqual([false, true]);
  });
});
