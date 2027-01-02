import { describe, expect, test } from "bun:test";
import { type EarlierSend, sendRuling } from "./send-rule.ts";

const second = 1_000;
const minute = 60 * second;
const now = 100 * minute;
const plain = undefined;

const open = (id: string, ago: number): EarlierSend => ({ id, at: now - ago, outcome: "open" });
const lost = (id: string, ago: number, took = 0): EarlierSend => ({ id, at: now - ago, outcome: "lost", endedAt: now - ago + took });
const asked = (earlier: EarlierSend): EarlierSend => ({ ...earlier, asked: true });
const sent = (id: string, ago: number): EarlierSend => ({ id, at: now - ago, outcome: "committed", endedAt: now - ago });

describe("a message with the same recipient and text", () => {
  test("goes out if there was none before", () => {
    expect(sendRuling([], plain, now)).toEqual({ _tag: "Send" });
  });

  test("waits while the earlier one is on its way, with a yes too", () => {
    for (const request of [plain, "a"]) expect(sendRuling([open("a", 59 * second)], request, now)).toEqual({ _tag: "Wait", attempt: "a", until: now + second });
  });

  test("asks the person within 60 s of a lost reply too, and names the end of that time", () => {
    for (const request of [plain, "a"]) expect(sendRuling([asked(lost("a", 90 * second, 50 * second))], request, now)).toEqual({ _tag: "AskPerson", attempt: "a", until: now + 20 * second });
  });

  test("is held for 10 min after a success, and repeatOf sends it on purpose", () => {
    const earlier = [sent("a", 9 * minute)];
    expect(sendRuling(earlier, plain, now)).toEqual({ _tag: "AlreadySent", attempt: "a", at: now - 9 * minute });
    expect(sendRuling(earlier, "a", now)).toEqual({ _tag: "Send", sentBefore: now - 9 * minute });
  });

  test("is held once more if it arrived after the question about it", () => {
    for (const ago of [minute, 20 * minute]) expect(sendRuling([asked(sent("a", ago))], "a", now)).toEqual({ _tag: "AlreadySent", attempt: "a", at: now - ago });
  });

  test("takes a time that is still to come as now", () => {
    expect(sendRuling([sent("a", -2 * minute)], plain, now)).toEqual({ _tag: "AlreadySent", attempt: "a", at: now });
    expect(sendRuling([lost("a", -2 * minute)], plain, now)).toEqual({ _tag: "AskPerson", attempt: "a", until: now + minute });
  });

  test("goes out 10 min after a success, and names the earlier time", () => {
    expect(sendRuling([sent("a", 10 * minute)], plain, now)).toEqual({ _tag: "Send", sentBefore: now - 10 * minute });
  });

  test("asks the person after a lost reply, and a yes that names it goes out as the same message", () => {
    for (const earlier of [lost("a", 2 * minute), open("a", 2 * minute)]) {
      for (const each of [earlier, asked(earlier)]) expect([plain, "a"].map((request) => sendRuling([each], request, now))).toEqual([{ _tag: "AskPerson", attempt: "a" }, { _tag: "Send", continues: "a" }]);
    }
  });

  test("needs a yes to the newest lost attempt", () => {
    expect(["a", "b"].map((request) => sendRuling([lost("a", 4 * minute), lost("b", 2 * minute)], request, now))).toEqual([{ _tag: "AskPerson", attempt: "b" }, { _tag: "Send", continues: "b" }]);
  });

  test("is held with the time of the newest copy if repeatOf names an older one", () => {
    expect(sendRuling([sent("a", 40 * minute), sent("b", 20 * minute)], "a", now)).toEqual({ _tag: "AlreadySent", attempt: "b", at: now - 20 * minute });
    expect(sendRuling([sent("a", 40 * minute), lost("b", 20 * minute)], "a", now)).toEqual({ _tag: "AskPerson", attempt: "b" });
  });

  test("is free of a lost attempt once a later one succeeded", () => {
    expect(sendRuling([lost("a", 40 * minute), sent("b", 20 * minute)], plain, now)).toEqual({ _tag: "Send", sentBefore: now - 20 * minute });
  });
});

describe("each order of up to four calls", () => {
  const ends = ["sent", "lost", "open"] as const;
  const waits = [second, 61 * second, 11 * minute] as const;
  const orders = (earlier: ReadonlyArray<EarlierSend>, at: number, left: number, visit: (earlier: ReadonlyArray<EarlierSend>, at: number, request: string | undefined) => void): void => {
    for (const wait of waits) {
      const next = at + wait;
      for (const request of [plain, ...earlier.map(({ id }) => id)]) {
        visit(earlier, next, request);
        if (left === 1 || sendRuling(earlier, request, next)._tag !== "Send") continue;
        for (const end of ends) orders([...earlier, { id: `m${earlier.length}`, at: next, outcome: end === "sent" ? "committed" : end, ...(end === "open" ? {} : { endedAt: next }) }], next, left - 1, visit);
      }
    }
  };

  test("sends nothing after a message whose arrival is unknown but the yes that names it, 60 s later", () => {
    let count = 0;
    orders([], 0, 4, (earlier, at, request) => {
      count += 1;
      const newest = earlier.at(-1);
      if (newest === undefined || newest.outcome === "committed") return;
      const isYes = request === newest.id && at - newest.at >= minute;
      expect(sendRuling(earlier, request, at)).toEqual(isYes ? { _tag: "Send", continues: newest.id } : expect.not.objectContaining({ _tag: "Send" }));
    });
    expect(count).toBeGreaterThan(500);
  });

  test("leaves a way to send the message again", () => {
    orders([], 0, 3, (earlier, at) => {
      const newest = earlier.at(-1);
      const later = at + 11 * minute;
      expect(sendRuling(earlier, newest?.id, later)._tag).toBe("Send");
      if (newest?.outcome === "committed") expect([sendRuling(earlier, plain, later)._tag, sendRuling(earlier, newest.id, at)._tag]).toEqual(["Send", "Send"]);
    });
  });
});
