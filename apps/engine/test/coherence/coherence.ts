import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Refused } from "@ownmcp.dev/browser/errors";
import { Effect, Schema } from "effect";
import { programless } from "../../src/lease.ts";
import { type Browser, compare, differing, leaksIn, redactRows, type Row, type Rule, type Signal, store } from "./compare.ts";
import { asListed, deviations, knownInReadTab, type Known, notShown } from "./known.ts";
import { startSite, startWire, type Site, type WireServer } from "./servers.ts";
import { type Fault, type Opened, ordinaryChrome, type Read, type Reader, readTab, signInWindow } from "./tabs.ts";
import { toolsIn } from "./tools.ts";
import { changedValues, firstLoad, type Judge, Wire, wireSignals, withHeader } from "./wire.ts";

const environment = (name: string) => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Set ${name}.`);
  return path.resolve(value);
};

const tools = toolsIn(environment("COHERENCE_TOOLS"));

const output = environment("COHERENCE_OUTPUT");

const Report = Schema.Record(Schema.String, Schema.Json);

const judge: Judge = (context) => {
  const { stdout, success } = Bun.spawnSync([process.execPath, tools.judge], { stdin: new TextEncoder().encode(JSON.stringify(context)), stderr: "inherit" });
  if (!success) throw new Error("RQ4 gave no judgement.");
  return Schema.decodeUnknownSync(Schema.fromJsonString(Report))(stdout.toString());
};

const rounds = 5;

const minutes = (count: number) => count * 60_000;

const tolerances: Readonly<Record<string, number>> = { "100 ms timer": 5, "frames per second": 2 };

const fromCommandLineOrTyped = [1, 2];

const steadyClock = process.platform !== "darwin" || process.env["RUNNER_ENVIRONMENT"] !== "github-hosted";

const ruleOf = (name: string): Rule => {
  if (name === "history length") return { kind: "ordinary", values: fromCommandLineOrTyped };
  const distance = tolerances[name];
  if (distance === undefined) return { kind: "exact" };
  return steadyClock ? { kind: "within", distance } : { kind: "observed", reason: "Runs of the same Chrome on a hosted macOS runner differ by more than the tolerance" };
};

const pageSignals = (report: unknown): ReadonlyArray<Signal> =>
  Object.entries(Schema.decodeUnknownSync(Report)(report)).map(([name, value]) => ({ layer: "L2", name, value, rule: ruleOf(name) }));

let site: Site;
let wire: WireServer;
let reference: ReadonlyArray<Signal>;
let referenceWire: Wire;
const references: Array<{ readonly signals: ReadonlyArray<Signal>; readonly browsers: ReadonlyArray<Browser> }> = [];
const baselines = new Map<Reader, ReadonlyArray<string>>();
let windowBaseline: ReadonlyArray<string> | undefined;
const summary: Array<string> = [];
const repeats = new Map<string, ReadonlyArray<string>>();

const screenSize = () => reference.find(({ layer, name }) => layer === "L2" && name === "screen size")?.value ?? null;

const openedWire = (): Opened => ({ layer: "L1", origin: wire.origin, open: site.open, arguments: wire.trust });

const openedPage = (): Opened => ({ layer: "L2", origin: site.origin, open: site.open, arguments: [] });

const bothLayers = async (subject: string, read: (tab: Opened) => Promise<Read>) => {
  const { loaded, repeated } = await firstLoad(async () => {
    const { report, browser } = await read(openedWire());
    return { wire: Schema.decodeUnknownSync(Wire)(report), browser };
  });
  repeats.set(subject, [...(repeats.get(subject) ?? []), ...repeated]);
  const inPage = await read(openedPage());
  return { wire: loaded.wire, signals: [...wireSignals(loaded.wire, judge), ...pageSignals(inPage.report)], browsers: [loaded.browser, inPage.browser] };
};

const pageOnly = async (reader: Reader, fault: Fault) => {
  const { report, browser } = await readTab(reader, openedPage(), fault);
  return { signals: pageSignals(report), browsers: [browser] };
};

const recorded = (name: string, subject: { readonly signals: ReadonlyArray<Signal>; readonly browsers: ReadonlyArray<Browser> }) => {
  const layers = new Set(subject.signals.map(({ layer }) => layer));
  const rows = compare(
    reference.filter(({ layer }) => layers.has(layer)),
    subject.signals,
  );
  store(output, name, rows, subject.browsers);
  return rows;
};

const cells = (row: Row): ReadonlyArray<string> => {
  const line = (reference: string, subject: string) => [`| ${row.layer} | ${row.signal} | ${reference} | ${subject} |`.replaceAll("\n", " ")];
  const quoted = (value: Schema.Json) => `\`${JSON.stringify(value)}\``;
  if (row.outcome === "missing") return row.from === "reference" ? line("missing", quoted(row.value)) : line(quoted(row.value), "missing");
  return row.outcome === "differs" ? line(quoted(row.reference), quoted(row.subject)) : [];
};

const listed = ({ id, reason, decision }: Known) => `- ${id}, ${decision}: ${reason}.`;

const table = (title: string, rows: ReadonlyArray<Row>, known: ReadonlyArray<Known>) => {
  const differences = redactRows(rows).flatMap(cells);
  const equal = rows.filter(({ outcome }) => outcome === "equal").length;
  const skipped = rows.flatMap((row) => (row.outcome === "not compared" ? [`- Not compared: ${row.layer} ${row.signal}. ${row.reason}.`] : []));
  summary.push(`### ${title}`, "", `${equal} signals equal, ${differences.length} differ, ${skipped.length} not compared.`, "", ...known.map(listed), ...skipped, "", ...(differences.length === 0 ? [] : [`| Layer | Signal | Ordinary Chrome | ${title} |`, "| --- | --- | --- | --- |", ...differences, ""]));
};

beforeAll(async () => {
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  site = startSite();
  wire = await startWire(tools.trackme, site.origin);
  for (let round = 0; round < rounds; round += 1) {
    const read = await bothLayers("ordinary Chrome", ordinaryChrome);
    references.push(read);
    if (round === 0) {
      reference = read.signals;
      referenceWire = read.wire;
    }
  }
}, minutes(8));

afterAll(async () => {
  await wire?.stop();
  await site?.stop();
});

const summarized = () => {
  const limits = (notShown[process.platform] ?? []).map((limit) => `- ${limit}`);
  return [`## Tabs of the engine against ordinary Chrome ${tools.chromeVersion} on ${process.platform}`, "", ...summary, "### Loads taken again in a new Chrome after a network error", "", ...[...repeats].map(([subject, reasons]) => `- ${subject}: ${reasons.length}${reasons.map((reason) => `, ${reason}`).join("")}`), "", "### What this comparison cannot show", "", ...limits, ""].join("\n");
};

describe("an ordinary Chrome", () => {
  test(`shows no difference between ${rounds} runs of itself`, () => {
    const found = references.map((read, index) => {
      const rows = recorded(`reference-${index + 1}`, read);
      return { run: index + 1, differences: differing(rows), signals: rows.length > 100 };
    });
    expect(found).toEqual(references.map((_, index) => ({ run: index + 1, differences: [], signals: true })));
  });
});

describe("a read tab that the lease opened and the executor bound", () => {
  for (const reader of ["anonymous", "signed in"] as const) {
    test(
      `of an account that is ${reader} differs from an ordinary Chrome in the known signals and in no other`,
      async () => {
        const rows = recorded(reader.replace(" ", "-"), await bothLayers(`read tab, ${reader}`, (tab) => readTab(reader, tab)));
        baselines.set(reader, differing(rows));
        const known = knownInReadTab(screenSize())[process.platform] ?? [];
        table(`Read tab, account ${reader}`, rows, known);
        expect(deviations(rows, known)).toEqual(asListed);
      },
      minutes(4),
    );
  }
});

test(
  "the sign-in window of a new account differs from an ordinary Chrome in no signal",
  async () => {
    const rows = recorded("sign-in-window", await bothLayers("sign-in window", signInWindow));
    table("Sign-in window", rows, []);
    windowBaseline = differing(rows);
    expect(windowBaseline).toEqual([]);
  },
  minutes(4),
);

const swallowing: Fault = { call: (chrome) => (method, params, sessionId, within) => (method === "Emulation.setFocusEmulationEnabled" ? Effect.succeed({}) : chrome.call(method, params, sessionId, within)) };

const foreignUserAgent: Fault = {
  call: (chrome) => (method, params, sessionId, within) =>
    method === "Emulation.setFocusEmulationEnabled" ? Effect.andThen(chrome.call("Emulation.setUserAgentOverride", { userAgent: "Coherence/1.0" }, sessionId), chrome.call(method, params, sessionId, within)) : chrome.call(method, params, sessionId, within),
};

const observedConsole: Fault = {
  call: (chrome) => (method, params, sessionId, within) => (method === "Page.createIsolatedWorld" ? Effect.andThen(chrome.call("Runtime.enable", {}, sessionId), chrome.call(method, params, sessionId, within)) : chrome.call(method, params, sessionId, within)),
};

const withoutVisibleSize: Fault = {
  call: (chrome) => (method, params, sessionId, within) => (method === "Emulation.setVisibleSize" ? Effect.fail(new Refused({ method, detail: "wasn't found" })) : chrome.call(method, params, sessionId, within)),
};

const movedMouse: Fault = { whileCounting: (chrome, sessionId) => chrome.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100 }, sessionId) };

const Described = Schema.Struct({ targetInfo: Schema.Record(Schema.String, Schema.Json) });

const loggedByShell = `void fetch(${JSON.stringify(programless)}).catch(() => {})`;

const shellAsHiddenTarget: Fault["call"] = (chrome) => (method, params, sessionId, within) => {
  if (process.platform === "darwin" && method === "Target.setDiscoverTargets") return Effect.succeed({});
  if (method === "Runtime.evaluate" && String(Reflect.get(params ?? {}, "expression")).includes(programless)) return chrome.call(method, { expression: loggedByShell }, sessionId, within);
  const answer = chrome.call(method, params, sessionId, within);
  if (process.platform !== "darwin" || method !== "Target.getTargetInfo") return answer;
  return Effect.map(answer, (reply) => ({ targetInfo: { ...Schema.decodeUnknownSync(Described)(reply).targetInfo, type: "other" } }));
};

const contexts = ["page", "dedicated worker", "service worker", "cross-origin iframe"];

const caught = (rows: ReadonlyArray<Row>, named: ReadonlyArray<string>, before = baselines.get("anonymous")) => {
  const found = differing(rows);
  return { red: named.filter((signal) => found.includes(signal)), alreadyRed: before === undefined ? "no baseline" : named.filter((signal) => before.includes(signal)) };
};

const pageFaults: ReadonlyArray<{ readonly name: string; readonly fault: Fault; readonly named: ReadonlyArray<string> }> = [
  { name: "f-bare-hidden", fault: swallowing, named: ["L2 focus", ...(process.platform === "darwin" ? ["L2 visibility state", ...(steadyClock ? ["L2 frames per second", "L2 100 ms timer"] : [])] : [])] },
  { name: "f-cross-context", fault: foreignUserAgent, named: ["L2 service worker user agent equals the page"] },
  { name: "f-runtime-enable", fault: observedConsole, named: ["L2 an error logged at load runs Error.prepareStackTrace", "L2 console runs Error.prepareStackTrace"] },
  { name: "f-input", fault: movedMouse, named: ["L2 input events"] },
  ...(process.platform === "darwin" ? [{ name: "f-visible-size", fault: withoutVisibleSize, named: ["L2 available screen size"] }] : []),
];

const browserFaults: ReadonlyArray<{ readonly name: string; readonly fault: Fault; readonly named: ReadonlyArray<string> }> = [
  { name: "f-headless", fault: { arguments: ["--headless=new"] }, named: ["L1 navigation: header user-agent", ...contexts.map((context) => `L2 ${context} user agent`)] },
  { name: "f-shell", fault: { executable: tools.shell, call: shellAsHiddenTarget }, named: ["L1 navigation: JA4_r", "L1 navigation: header accept-language", "L2 page brands", "L2 plugins", ...(process.platform === "darwin" ? ["L2 WebGL renderer"] : [])] },
];

describe("a planted fault", () => {
  for (const { name, fault, named } of pageFaults) {
    test(
      `${name} turns its named signals red`,
      async () => {
        expect(caught(recorded(name, await pageOnly("anonymous", fault)), named)).toEqual({ red: [...named], alreadyRed: [] });
      },
      minutes(3),
    );
  }

  for (const { name, fault, named } of browserFaults) {
    test(
      `${name} turns its named signals red`,
      async () => {
        expect(caught(recorded(name, await bothLayers(name, (tab) => readTab("anonymous", tab, fault))), named)).toEqual({ red: [...named], alreadyRed: [] });
      },
      minutes(4),
    );
  }

  test(
    "f-window turns the languages of the sign-in window red",
    async () => {
      const named = ["L1 navigation: header accept-language", "L2 page languages"];
      expect(caught(recorded("f-window", await bothLayers("f-window", (tab) => signInWindow(tab, { arguments: ["--accept-lang=de"] }))), named, windowBaseline)).toEqual({ red: named, alreadyRed: [] });
    },
    minutes(4),
  );

  test(
    "f-silent-worker: a visit fails when the dedicated worker sends no values",
    async () => {
      await expect(ordinaryChrome({ ...openedPage(), open: () => site.open(true) })).rejects.toThrow("The dedicated worker sent no values");
    },
    minutes(2),
  );

  test(
    "f-lost-request: a visit whose request fails in each load ends with the error of the page after the third load",
    async () => {
      let loads = 0;
      const load = async () => {
        loads += 1;
        const server = await startWire(tools.trackme, site.origin);
        try {
          const { report } = await ordinaryChrome({ layer: "L1", origin: server.origin, open: () => site.open(false, server.stop), arguments: server.trust });
          return { wire: Schema.decodeUnknownSync(Wire)(report) };
        } finally {
          await server.stop();
        }
      };
      await expect(firstLoad(load)).rejects.toThrow("The page failed: TypeError: Failed to fetch");
      expect(loads).toBe(3);
    },
    minutes(0.5),
  );

  test("f-value turns the signal of each changed value red", () => {
    const against = wireSignals(referenceWire, judge);
    const found = Object.entries(changedValues).map(([signal, change]) => ({ signal, red: differing(compare(against, wireSignals(change(referenceWire), judge))).includes(signal) }));
    expect(found).toEqual(Object.keys(changedValues).map((signal) => ({ signal, red: true })));
  });

  test("f-rq4 turns the mode dimension of a fetch red for sec-fetch-mode navigate with sec-fetch-dest empty", () => {
    const modeOf = (captured: Wire) => wireSignals(captured, judge).find(({ name }) => name === "fetch GET: RQ4 mode")?.value;
    expect({ before: modeOf(referenceWire), after: modeOf(withHeader(referenceWire, "fetch GET", "sec-fetch-mode", "navigate")) }).toEqual({
      before: { code: "v", signals: [] },
      after: { code: "x", signals: expect.arrayContaining(["navigate_dest_empty"]) },
    });
  });

  test("f-redaction: the scan of the stored files finds a planted address, cookie value and token when the redaction is off, and none when it is on", () => {
    const planted = { address: "203.0.113.7", cookie: "planted-cookie-value", token: "planted-token-value" };
    const headers = { "x-forwarded-for": planted.address, cookie: `session=${planted.cookie}`, authorization: `Bearer ${planted.token}` };
    const captured = Object.entries(headers).reduce((held, [name, value]) => withHeader(held, "navigation", name, value), referenceWire);
    const rows = compare(wireSignals(referenceWire, judge), wireSignals(captured, judge));
    const leaks = (redaction?: Parameters<typeof store>[4]) => {
      const directory = mkdtempSync("/tmp/ownmcp-coherence-redaction-");
      try {
        store(directory, "planted", rows, [], redaction);
        return leaksIn(directory, [planted.cookie, planted.token]).map(({ leak }) => leak);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    expect({ off: leaks((_, value) => value), on: leaks() }).toEqual({ off: [planted.address, planted.cookie, planted.token], on: [] });
  });
});

test("the stored files and the summary hold no address and no host name other than localhost", () => {
  const text = summarized();
  writeFileSync(path.join(output, "summary.md"), text);
  expect(leaksIn(output)).toEqual([]);
  const { GITHUB_STEP_SUMMARY: page, GITHUB_OUTPUT: results } = process.env;
  if (page !== undefined) appendFileSync(page, text);
  if (results !== undefined) appendFileSync(results, "clean=true\n");
});
