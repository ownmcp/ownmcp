import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Duration, Effect, Option, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate, { stageAt } from "../fixtures/chat/candidate.ts";
import type { Behind, Candidate, Stage } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import { inventedDomain } from "../fixtures/chat/service.ts";
import type { BridgeEvent } from "../packages/bridge-sdk/connect.ts";
import type { Host } from "../packages/bridge-sdk/index.ts";
import { casesFolder, conformance, contractFile, readContract, readSuites, runCase, type Suite } from "./bridge-conformance.ts";

const contract = readContract(readFileSync(contractFile, "utf8"));

const suites = readSuites(casesFolder);

const now = Date.parse("2026-12-30T00:00:00Z");

const suiteOf = (platform: string): Suite => {
  const suite = suites.find((held) => held.platform === platform);
  if (suite === undefined) throw new Error(`${platform} has no cases`);
  return suite;
};

const reportOf = (candidate: Candidate, held: ReadonlyArray<Suite> = [suiteOf("LINE")]) => Effect.runPromise(conformance(candidate, contract, held, { only: held.map(({ platform }) => platform), now, longest: Duration.seconds(10) }));

const { capabilities } = chatBridge;

const ownDomain = "line.example";

const own = (address: string) => address.replace(inventedDomain, ownDomain);

const asking = (host: Host, prefix: string): Host => {
  const named = (address: string | URL | Request) => {
    const url = new URL(address instanceof Request ? address.url : address);
    return `${url.protocol}//${own(url.host)}${prefix}${url.pathname}${url.search}`;
  };
  return { ...host, fetch: (address, ...rest) => host.fetch(named(address), ...rest), webSocket: (address, ...rest) => host.webSocket(named(address), ...rest) };
};

const staged = (change: (stage: Stage) => Partial<Stage>): Candidate["stage"] => (start) => Effect.map(stageAt(ownDomain)(start), (stage) => ({ ...stage, ...change(stage) }));

const renamed = (prefix = ""): Candidate => ({
  ...defaultCandidate,
  platforms: ["LINE"],
  behind: "local server",
  stage: stageAt(ownDomain),
  bridge: {
    ...chatBridge,
    capabilities: { ...capabilities, requests: capabilities.requests.map((request) => ({ ...request, destination: own(request.destination) })) },
    signIn: (host, attempt) => chatBridge.signIn(asking(host, prefix), attempt),
    connect: (host, saved) => chatBridge.connect(asking(host, prefix), saved),
  },
});

const reversed = (held: ReadonlyMap<string, Uint8Array>) => new Map([...held].map(([key, value]) => [key, value.toReversed()]));

const storing = (host: Host): Host => ({
  ...host,
  store: {
    ...host.store,
    get: (key) => Effect.map(host.store.get(key), Option.map((value) => value.toReversed())),
    transact: (reads, merge) =>
      host.store.transact(reads, (held) => {
        const { set, ...change } = merge(reversed(held));
        return { ...change, ...(set === undefined ? {} : { set: reversed(set) }) };
      }),
  },
});

const withItsOwnSession = (candidate: Candidate): Candidate => ({
  ...candidate,
  bridge: {
    ...candidate.bridge,
    ...(chatBridge.state === undefined ? {} : { state: { migrate: (from, held) => reversed(chatBridge.state?.migrate(from, reversed(held)) ?? held), opens: (held) => chatBridge.state?.opens(reversed(held)) === true } }),
    signIn: (host, attempt) => candidate.bridge.signIn(storing(host), attempt),
    connect: (host, saved) => candidate.bridge.connect(storing(host), saved),
  },
  stage: staged(({ session }) => ({ session: reversed(session) })),
});

const ofItsOwn: Candidate = {
  ...renamed("/own"),
  stage: staged(({ reach }) => ({
    reach: (address) => {
      const url = new URL(address);
      url.pathname = url.pathname.startsWith("/own/") ? url.pathname.slice("/own".length) : "/nowhere";
      return reach(url);
    },
  })),
};

const sealed = (happening: Happening): Happening => (happening._tag === "MessageSent" && happening.message.text !== undefined ? { ...happening, message: { ...happening.message, text: `~${happening.message.text}` } } : happening);

const opened = (event: BridgeEvent): BridgeEvent => (event._tag === "Batch" ? { ...event, changes: event.changes.map((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, text: change.message.text.slice(1) } } : change)) } : event);

const withSealedTexts = (candidate: Candidate): Candidate => ({
  ...candidate,
  bridge: { ...candidate.bridge, connect: (host, saved) => Effect.map(candidate.bridge.connect(host, saved), (connection) => ({ ...connection, events: Stream.map(connection.events, opened) })) },
  stage: staged(({ play }) => ({ play: (happening) => play(sealed(happening)) })),
});

const controlsIn = (lines: ReadonlyArray<string>) => lines.filter((line) => line.startsWith("control: LINE, "));

describe.concurrent("the control with the invented bridge", () => {
  test.each([
    ["other addresses", renamed()],
    ["other addresses and a session format of its own", withItsOwnSession(renamed())],
  ])("fails each case of a wrapper of the invented bridge with %s", async (_, wrapper) => {
    const { lines, failures } = await reportOf(wrapper);
    expect(lines).toContain("     the invented bridge passes this case too, so it proves nothing about LINE");
    expect(lines).toContain("LINE, route linked: 0 of 7 cases pass, 0 with current evidence");
    expect(lines).toContain("Every platform, route linked: 0 of 13 cases pass");
    expect(lines.at(-1)).toBe("Behind the bridge: local server. 0 of 20 cases pass, 0 recorded, 0 not declared, 0 whose control ended before its first step.");
    expect(failures).toBe(20);
  });

  test("leaves a bridge with a protocol of its own green, and names each control that proves nothing", async () => {
    const { lines, failures } = await reportOf({ ...ofItsOwn, without: ["pushed history"] });
    expect({ failed: lines.filter((line) => line.startsWith("FAIL")), failures }).toEqual({ failed: [], failures: 0 });
    const controls = controlsIn(lines);
    expect(controls).toHaveLength(7);
    expect(controls.filter((line) => line.includes("case code-then-pin: the invented bridge ended by the time limit: step 2: the bridge did not take CodeShown"))).toHaveLength(1);
    expect(controls.filter((line) => line.includes("ended before its first step, which proves nothing: before the first step: "))).toHaveLength(6);
    expect(lines.at(-1)).toBe("Behind the bridge: local server. 19 of 20 cases pass, 0 recorded, 1 not declared, 18 whose control ended before its first step.");
  });

  test("names a control that a check of the case ends", async () => {
    const { lines } = await reportOf(withSealedTexts(renamed()));
    expect(controlsIn(lines).filter((line) => line.includes("the invented bridge ended at a check of the case: step 2: arrived.change.message.text: expected"))).toHaveLength(1);
  });

  test("outlives a frame that the invented bridge cannot read", async () => {
    using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, held) => (held.upgrade(request) ? undefined : new Response(null, { status: 404 })), websocket: { open: (socket) => void socket.send(new Uint8Array([8, 1])), message: () => {} } });
    const [bridgeCase] = suiteOf("LINE").cases.cases.filter(({ starts }) => starts === "linked");
    if (bridgeCase === undefined) throw new Error("LINE has a case with a session");
    const candidate: Candidate = { ...defaultCandidate, stage: (start) => Effect.map(defaultCandidate.stage(start), (stage) => ({ ...stage, reach: () => server.url.href })) };
    expect(await Effect.runPromise(runCase(candidate, bridgeCase, "linked", Duration.seconds(1)))).toEqual({ end: "start", problems: ["before the first step: no event arrived within 1 s"], undeclared: [] });
  });

  test("is not played for the invented bridge itself", async () => {
    const { lines, failures } = await reportOf(defaultCandidate);
    expect({ controls: lines.filter((line) => line.startsWith("control: ")), last: lines.at(-1), failures }).toEqual({ controls: [], last: "Behind the bridge: invented service. 20 of 20 cases pass, 0 recorded, 0 not declared.", failures: 0 });
  });
});

describe.concurrent("a candidate for a platform", () => {
  const refused = async (parts: { readonly behind?: string; readonly platforms?: Candidate["platforms"] }) => {
    const { behind: _, ...silent } = ofItsOwn;
    return reportOf({ ...silent, ...parts } as Candidate);
  };

  test.each([[{}], [{ behind: "recorded" }]])("runs no case if it does not say what stands behind its bridge: %j", async (parts) => {
    expect(await refused(parts)).toEqual({ lines: ['REFUSED the candidate does not say what stands behind its bridge, and behind has to be "scripted library" or "local server"', "No case ran."], failures: 1 });
  });

  test.each<[{ readonly behind: Behind; readonly platforms: Candidate["platforms"] }]>([[{ behind: "invented service", platforms: ["LINE"] }], [{ behind: "local server", platforms: "all" }]])("runs no case if it passes for the invented one: %j", async (parts) => {
    expect(await refused(parts)).toEqual({ lines: ['REFUSED "invented service" stands behind the bridge of fixtures/chat/candidate.ts alone, which has the platforms "all"', "No case ran."], failures: 1 });
  });

  test("fails if its file names an address of the invented service", async () => {
    const { lines } = await reportOf({ ...ofItsOwn, bridge: { ...ofItsOwn.bridge, capabilities: { ...ofItsOwn.bridge.capabilities, requests: [...ofItsOwn.bridge.capabilities.requests, ...capabilities.requests.slice(0, 2)] } } });
    expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual(["FAIL requests in capabilities.json names wss://chat.invented.example and wss://*.chat.invented.example, which is the invented service and no part of a platform"]);
  });
});

test("the last line counts the cases with a current observation and those that are not declared", async () => {
  const line = suiteOf("LINE");
  const entries = line.claims.entries.map((entry) => (entry.case === "token-renewed" ? { ...entry, source: { ...entry.source, class: "observation" as const } } : entry));
  const { lines } = await reportOf({ ...defaultCandidate, without: ["pushed history"] }, [{ ...line, claims: { ...line.claims, entries } }]);
  expect(lines.at(-1)).toBe("Behind the bridge: invented service. 19 of 20 cases pass, 1 recorded, 1 not declared.");
});
