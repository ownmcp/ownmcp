import { describe, expect, test } from "bun:test";
import { type EarlierSend, type SendRequest, sendRuling } from "./send-rule.ts";

const second = 1_000;
const minute = 60 * second;
const now = 100 * minute;
const none: SendRequest = { control: "none" };
const intent: SendRequest = { control: "intent" };
const repeat = (of: string): SendRequest => ({ control: "repeat", of });

const open = (id: string, ago: number): EarlierSend => ({ id, at: now - ago, outcome: "open" });
const lost = (id: string, ago: number, took = 0): EarlierSend => ({ id, at: now - ago, outcome: "lost", endedAt: now - ago + took });
const agreed = (earlier: EarlierSend): EarlierSend => ({ ...earlier, agreed: true });
const sent = (id: string, ago: number): EarlierSend => ({ id, at: now - ago, outcome: "committed", endedAt: now - ago });

describe("a message with the same recipient and text", () => {
  test("goes out if there was none before", () => {
    for (const request of [none, intent]) expect(sendRuling([], request, now)).toEqual({ _tag: "Send" });
  });

  test("waits while the earlier one is on its way, with every control", () => {
    for (const request of [none, intent, repeat("a")]) expect(sendRuling([open("a", 59 * second)], request, now)).toEqual({ _tag: "Wait", attempt: "a", until: now + second });
  });

  test("asks the person within 60 s of a lost reply too, and names the end of that time", () => {
    for (const request of [none, intent, repeat("a")]) expect(sendRuling([agreed(lost("a", 90 * second, 50 * second))], request, now)).toEqual({ _tag: "AskPerson", attempt: "a", until: now + 20 * second });
  });

  test("is held for 10 min after a success, and repeatOf sends it on purpose", () => {
    const earlier = [sent("a", 9 * minute)];
    for (const request of [none, intent]) expect(sendRuling(earlier, request, now)).toEqual({ _tag: "AlreadySent", attempt: "a", at: now - 9 * minute });
    expect(sendRuling(earlier, repeat("a"), now)).toEqual({ _tag: "Send", sentBefore: now - 9 * minute });
  });

  test("takes a time that is still to come as now", () => {
    expect(sendRuling([sent("a", -2 * minute)], none, now)).toEqual({ _tag: "AlreadySent", attempt: "a", at: now });
    expect(sendRuling([lost("a", -2 * minute)], intent, now)).toEqual({ _tag: "AskPerson", attempt: "a", until: now + minute });
  });

  test("goes out 10 min after a success, and names the earlier time", () => {
    for (const request of [none, intent]) expect(sendRuling([sent("a", 10 * minute)], request, now)).toEqual({ _tag: "Send", sentBefore: now - 10 * minute });
  });

  test("asks the person after a lost reply, and a yes goes out as the same message", () => {
    for (const earlier of [lost("a", 2 * minute), open("a", 2 * minute)]) {
      for (const request of [none, repeat("a"), intent]) expect(sendRuling([earlier], request, now)).toEqual({ _tag: "AskPerson", attempt: "a" });
      expect([none, repeat("a"), intent].map((request) => sendRuling([agreed(earlier)], request, now))).toEqual([{ _tag: "AskPerson", attempt: "a" }, { _tag: "AskPerson", attempt: "a" }, { _tag: "Send", continues: "a" }]);
    }
  });

  test("needs a yes to the newest lost attempt", () => {
    expect(sendRuling([agreed(lost("a", 4 * minute)), lost("b", 2 * minute)], intent, now)).toEqual({ _tag: "AskPerson", attempt: "b" });
  });

  test("is held with the time of the newest copy if repeatOf names an older one", () => {
    expect(sendRuling([sent("a", 40 * minute), sent("b", 20 * minute)], repeat("a"), now)).toEqual({ _tag: "AlreadySent", attempt: "b", at: now - 20 * minute });
    expect(sendRuling([sent("a", 40 * minute), lost("b", 20 * minute)], repeat("a"), now)).toEqual({ _tag: "AskPerson", attempt: "b" });
  });

  test("is free of a lost attempt once a later one succeeded", () => {
    expect(sendRuling([lost("a", 40 * minute), sent("b", 20 * minute)], none, now)).toEqual({ _tag: "Send", sentBefore: now - 20 * minute });
  });
});

describe("each order of up to four calls", () => {
  const ends = ["sent", "lost", "open"] as const;
  const waits = [second, 61 * second, 11 * minute] as const;
  const orders = (earlier: ReadonlyArray<EarlierSend>, at: number, left: number, visit: (earlier: ReadonlyArray<EarlierSend>, at: number, request: SendRequest) => void): void => {
    for (const wait of waits) {
      const next = at + wait;
      for (const request of [none, intent, ...earlier.map(({ id }) => repeat(id))]) {
        visit(earlier, next, request);
        if (left === 1) continue;
        const answered = request.control === "intent" ? earlier.map(agreed) : earlier;
        if (sendRuling(answered, request, next)._tag !== "Send") continue;
        for (const end of ends) orders([...earlier, { id: `m${earlier.length}`, at: next, outcome: end === "sent" ? "committed" : end, ...(end === "open" ? {} : { endedAt: next }) }], next, left - 1, visit);
      }
    }
  };

  test("sends nothing within 60 s of a message whose arrival is unknown, and continues it after a yes", () => {
    let count = 0;
    orders([], 0, 4, (earlier, at, request) => {
      count += 1;
      const newest = earlier.at(-1);
      if (newest === undefined || newest.outcome === "committed") return;
      expect(sendRuling(earlier, request, at)._tag).not.toBe("Send");
      const ruling = sendRuling(earlier.map(agreed), request, at);
      if (ruling._tag !== "Send") return;
      expect({ request, waited: at - newest.at >= minute, ruling }).toEqual({ request: intent, waited: true, ruling: { _tag: "Send", continues: newest.id } });
    });
    expect(count).toBeGreaterThan(1_000);
  });

  test("leaves a way to send the message again", () => {
    orders([], 0, 3, (earlier, at) => {
      const newest = earlier.at(-1);
      const later = at + 11 * minute;
      expect(sendRuling(earlier.map(agreed), intent, later)._tag).toBe("Send");
      if (newest?.outcome === "committed") expect([sendRuling(earlier, none, later)._tag, sendRuling(earlier, repeat(newest.id), at)._tag]).toEqual(["Send", "Send"]);
    });
  });
});
