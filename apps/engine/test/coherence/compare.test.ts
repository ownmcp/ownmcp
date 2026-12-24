import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compare, differing, redacted, redactRows, type Signal, store } from "./compare.ts";
import { deviations, type Known } from "./known.ts";
import { PageFailed } from "./servers.ts";
import { type Capture, firstLoad, type Wire, wireSignals, withHeader, withoutResumption } from "./wire.ts";

const signal = (name: string, value: Signal["value"], rule: Signal["rule"] = { kind: "exact" }): Signal => ({ layer: "L1", name, value, rule });

describe("the comparison of two browsers", () => {
  test("lists a changed, a missing and an added signal, and no equal one", () => {
    const reference = [signal("same", { a: 1, b: 2 }), signal("changed", "x"), signal("missing", true)];
    expect(differing(compare(reference, [signal("same", { b: 2, a: 1 }), signal("changed", "y"), signal("added", 1)]))).toEqual(["L1 added (missing from the reference)", "L1 changed", "L1 missing (missing from the subject)"]);
  });

  test("keeps a measured null apart from a signal that one browser did not report", () => {
    expect(compare([signal("measured", "x"), signal("omitted", null)], [signal("measured", null)])).toEqual([
      { layer: "L1", signal: "measured", outcome: "differs", reference: "x", subject: null },
      { layer: "L1", signal: "omitted", outcome: "missing", from: "subject", value: null },
    ]);
  });

  test("does not count a signal that one browser stopped reporting as the known difference of that name", () => {
    const known = differing(compare([signal("size", 1)], [signal("size", 2)]));
    expect({ known, stopped: differing(compare([signal("size", 1)], [])) }).toEqual({ known: ["L1 size"], stopped: ["L1 size (missing from the subject)"] });
  });

  test("counts a header that one browser does not send as a measured difference", () => {
    const header: Signal = { ...signal("header", "?1"), absence: "measured" };
    expect(compare([header], [])).toEqual([{ layer: "L1", signal: "header", outcome: "differs", reference: "?1", subject: null }]);
  });

  test("accepts a number inside its distance and lists one outside", () => {
    const within = (value: number) => [signal("timer", value, { kind: "within", distance: 5 })];
    expect([104, 106].map((value) => differing(compare(within(100), within(value))))).toEqual([[], ["L1 timer"]]);
  });

  test("accepts each value that an ordinary Chrome shows and lists another one", () => {
    const length = (value: number) => [signal("length", value, { kind: "ordinary", values: [1, 2] })];
    expect([1, 2, 3].map((value) => differing(compare(length(1), length(value))))).toEqual([[], [], ["L1 length"]]);
  });

  test("lists two shared headers that changed places, and not a header that one browser alone sends", () => {
    const order = (value: ReadonlyArray<string>) => [signal("order", value, { kind: "commonOrder" })];
    expect([["accept", "x-added", "cookie"], ["cookie", "accept"]].map((value) => differing(compare(order(["accept", "sec-fetch-user", "cookie"]), order(value))))).toEqual([[], ["L1 order"]]);
  });

  test("gives a resumed session the JA4_r of a fresh one", () => {
    expect(withoutResumption("t13d1518h2_002f,0035_0005,0029,002b_0403,0804")).toBe("t13d1517h2_002f,0035_0005,002b_0403,0804");
  });
});

describe("the list of known differences", () => {
  const frameless: Known = { id: "K", reason: "", decision: "open", signals: ["L1 size"], values: { "L1 size": [1280, 720] } };
  const against = (subject: ReadonlyArray<Signal>) => deviations(compare([signal("size", [980, 543]), signal("focus", true)], subject), [frameless]);

  test.each([
    ["accepts the listed difference", [signal("size", [1280, 720]), signal("focus", true)], {}],
    ["names a difference that is not listed", [signal("size", [1280, 720]), signal("focus", false)], { unlisted: ["L1 focus"] }],
    ["names a listed difference that is gone", [signal("size", [980, 543]), signal("focus", true)], { absent: ["L1 size"] }],
    ["names a listed difference with another value", [signal("size", [0, 0]), signal("focus", true)], { otherValue: ["L1 size"] }],
    ["names a listed signal that the subject stopped reporting", [signal("focus", true)], { unlisted: ["L1 size (missing from the subject)"], absent: ["L1 size"] }],
  ])("%s", (_, subject, expected) => {
    expect(against(subject)).toEqual({ unlisted: [], absent: [], otherValue: [], ...expected });
  });
});

describe("the redaction of a stored value", () => {
  test("covers a value that one browser alone reported", () => {
    expect(redactRows(compare([signal("host", "203.0.113.7")], []))).toEqual([{ layer: "L1", signal: "host", outcome: "missing", from: "subject", value: "<redacted 11>" }]);
  });

  test.each([
    ["an IPv4 address with a port", "for=203.0.113.7:443", "for=<redacted 15>"],
    ["an IPv6 address", "2001:db8::7", "<redacted 11>"],
    ["a host name", "https://www.example.com/a", "https://<redacted 15>/a"],
  ])("replaces %s", (_, value, stored) => {
    expect(redacted("header referer", value)).toBe(stored);
  });

  test.each([
    ["cookie", "a=b"],
    ["authorization", "Bearer abc"],
    ["x-csrf-token", "abc"],
  ])("replaces the whole value of the header %s", (name, value) => {
    expect(redacted(`navigation: header ${name}`, value)).toBe("[redacted:name]");
  });

  test.each(["https://localhost:8443/", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36", "159.0.8154.110", "text/html;q=0.9,*/*;q=0.8", "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)"])("keeps %s", (value) => {
    expect(redacted("header", value)).toBe(value);
  });
});

test("a stored difference names its run, its signal and the value of each browser", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-coherence-store-"));
  try {
    store(directory, "anonymous", compare([signal("focus", true)], [signal("focus", false)]), []);
    expect(JSON.parse(readFileSync(path.join(directory, "anonymous.jsonl"), "utf8"))).toEqual({ run: "anonymous", layer: "L1", signal: "focus", outcome: "differs", reference: true, subject: false });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("a wire capture after a network error in Chrome", () => {
  const capture: Capture = { http_version: "h2", method: "GET", tls: { ja4_r: "", ciphers: [], extensions: [] }, http2: { sent_frames: [{ frame_type: "HEADERS", headers: [":method: GET"] }] } };
  const clean: Wire = { navigation: capture, "fetch GET": capture, "fetch POST": capture };
  const reloaded = withHeader(clean, "navigation", "cache-control", "max-age=0");
  const loading = (wires: ReadonlyArray<Wire | Error>) => {
    const left = [...wires];
    return firstLoad(async () => {
      const next = left.shift() ?? clean;
      if (next instanceof Error) throw next;
      return { wire: next };
    });
  };

  test.each([
    ["Chrome reloaded the page", reloaded],
    ["The page failed: TypeError: Failed to fetch", new PageFailed("The page failed: TypeError: Failed to fetch")],
  ])("is taken again, with the reason: %s", async (reason, first) => {
    expect(await loading([first, clean])).toEqual({ loaded: { wire: clean }, repeated: [reason] });
  });

  test("ends with the error of the page after the third failed load, so a browser that always fails stays red", async () => {
    const failed = (load: number) => new PageFailed(`load ${load}`);
    await expect(loading([failed(1), failed(2), failed(3), clean])).rejects.toThrow("load 3");
  });

  test("ends at once with an error that is not the page's", async () => {
    await expect(loading([new Error("Chrome did not start"), clean])).rejects.toThrow("Chrome did not start");
  });

  test("is kept after the third load, so a browser that always sends the header still differs", async () => {
    const { loaded, repeated } = await loading([reloaded, reloaded, reloaded, clean]);
    const signals = (wire: Wire) => wireSignals(wire, () => ({}));
    expect({ repeated: repeated.length, differences: differing(compare(signals(clean), signals(loaded.wire))) }).toEqual({ repeated: 2, differences: ["L1 navigation: header cache-control"] });
  });

  test("is the only one taken again, and another difference is kept from the first load", async () => {
    const other = withHeader(clean, "navigation", "accept-language", "de");
    expect(await loading([other, clean])).toEqual({ loaded: { wire: other }, repeated: [] });
  });
});
