import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Duration, Effect, Option, Redacted } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate, Stage } from "../fixtures/chat/case.ts";
import type { KeyIn } from "../packages/bridge-sdk/attempt.ts";
import { type Capabilities, SiteAddress } from "../packages/bridge-sdk/capabilities.ts";
import { ChatError, type Host } from "../packages/bridge-sdk/index.ts";
import { casesFolder, conformance, contractFile, invented, readContract, readSuites, resendWatch } from "./bridge-conformance.ts";
import { attemptProblems } from "./bridge-conformance-attempt.ts";

const origin = "https://chat.invented.example";

const returned = (page: string) => `invented://${new URL(page).searchParams.get("attempt")}/person-1`;

interface Written {
  readonly attempt: () => string;
  readonly keyIn: (own: string, host: Host) => KeyIn<string>;
}

const subjectIn = (address: Redacted.Redacted<string>) => new URL(Redacted.value(address)).pathname.slice(1);

const careful: Written = {
  attempt: () => randomBytes(16).toString("hex"),
  keyIn: (own) => (address) => (new URL(Redacted.value(address)).host === own ? Option.some(subjectIn(address)) : Option.none()),
};

const candidateOf = (written: Partial<Written> = {}, more: Partial<Stage> = { returned }, declared: Partial<Capabilities> = {}): Candidate => {
  const { attempt, keyIn } = { ...careful, ...written };
  return {
    ...defaultCandidate,
    bridge: {
      ...chatBridge,
      capabilities: { ...chatBridge.capabilities, authentication: ["browser"], signIn: { pages: [origin], schemes: ["invented"] }, ...declared },
      signIn: (host, { offer }) => {
        const own = attempt();
        const page = { _tag: "Browser", place: { device: "this_device", destination: "An invented site", action: "Sign in", outcome: "Your chats" }, address: `${origin}/launch?attempt=${own}`, scheme: host.site === undefined ? "invented" : "site" } as const;
        return Effect.map(offer(page, keyIn(own, host)), (subject) => ({ authority: "invented", subject }));
      },
    },
    stage: (start) => Effect.map(defaultCandidate.stage(start), (stage) => ({ ...stage, ...more })),
  };
};

const endingOtherwise = (): Candidate => {
  const candidate = candidateOf();
  const { signIn } = candidate.bridge;
  const other = new ChatError.ChatError({ platform: "invented", op: "sign_in", reason: new ChatError.InvalidRequest({}) });
  return { ...candidate, bridge: { ...candidate.bridge, signIn: (host, attempt) => Effect.mapError(signIn(host, attempt), () => other) } };
};

const problemsOf = (candidate: Candidate, longest = Duration.seconds(8)) => Effect.runPromise(attemptProblems(candidate, "linked", { longest, resendWatch, sample: invented }));

describe.concurrent("the address of another attempt", () => {
  test("is refused by a bridge that looks for its own attempt", async () => {
    expect(await problemsOf(candidateOf())).toEqual([]);
  });

  test("is refused by a bridge whose site the person gives", async () => {
    const given = { site: "given", signIn: { pages: ["site"], schemes: ["site"] } } as const;
    expect(await problemsOf(candidateOf({}, { returned, site: SiteAddress.make(origin) }, given))).toEqual([]);
  });

  test("is left out for a bridge that opens no page", async () => {
    expect(await problemsOf(defaultCandidate)).toEqual([]);
  });

  test.each<[string, Candidate, string]>([
    ["takes each address", candidateOf({ keyIn: () => (address) => Option.some(subjectIn(address)) }), 'the address of another attempt ended the sign-in with {"json":{"authority":"invented","subject":"person-1"}}, and only Unauthenticated is right'],
    [
      "asks the service before it looks",
      candidateOf({ keyIn: (own, host) => (address) => (void host.fetch(`${origin}/chat`).catch(() => undefined), careful.keyIn(own, host)(address)) }),
      "the bridge sent 1 requests to the service after the address of another attempt, and only 0 is right",
    ],
    [
      "asks the service just after it refused",
      candidateOf({ keyIn: (own, host) => (address) => (setTimeout(() => void host.fetch(`${origin}/chat`).catch(() => undefined), 50), careful.keyIn(own, host)(address)) }),
      "the bridge sent 1 requests to the service after the address of another attempt, and only 0 is right",
    ],
    [
      "saves something before it looks",
      candidateOf({ keyIn: (own, host) => (address) => (Effect.runSync(host.store.transact(["seen"], () => ({ set: new Map([["seen", new Uint8Array([1])]]), remove: [], result: undefined }))), careful.keyIn(own, host)(address)) }),
      "the bridge changed the saved session after the address of another attempt",
    ],
    ["opens the same page each time", candidateOf({ attempt: () => "always" }), "two attempts open the same page or get the same address, so the bridge cannot tell them apart"],
    ["refuses its own address too", candidateOf({ keyIn: () => () => Option.none() }), 'the address of its own attempt ended the sign-in with {"refused":"Unauthenticated"}, so this probe proves nothing'],
    [
      "takes each address and names only a password",
      candidateOf({ keyIn: () => (address) => Option.some(subjectIn(address)) }, { returned }, { authentication: ["password"] }),
      'the address of another attempt ended the sign-in with {"json":{"authority":"invented","subject":"person-1"}}, and only Unauthenticated is right',
    ],
    ["ends with another error", endingOtherwise(), 'the address of another attempt ended the sign-in with {"refused":"InvalidRequest"}, and only Unauthenticated is right'],
    ["has no returned", candidateOf({}, {}), "signIn in capabilities.json names the scheme of an app, and the stage has no returned, so nobody sees whether the bridge takes the address of another attempt"],
  ])("fails a bridge that %s", async (_, candidate, problem) => {
    expect(await problemsOf(candidate)).toEqual([problem]);
  });

  test("is a part of the whole check", async () => {
    const { lines } = await Effect.runPromise(conformance(candidateOf({}, {}), readContract(readFileSync(contractFile, "utf8")), readSuites(casesFolder), { only: ["LINE"], now: Date.now(), longest: Duration.seconds(8) }));
    expect(lines.filter((line) => line.includes("address-of-another-attempt"))).toEqual([expect.stringMatching(/^FAIL Every platform, route linked, probe address-of-another-attempt: .* has no returned, /u)]);
  });

  test("is left out for a bridge whose app gives no address back, and the report names it", async () => {
    const linking: Candidate = { ...candidateOf({}, {}), without: ["returned address"] };
    const { lines } = await Effect.runPromise(conformance(linking, readContract(readFileSync(contractFile, "utf8")), readSuites(casesFolder), { only: ["LINE"], now: Date.now(), longest: Duration.seconds(8) }));
    expect(lines.filter((line) => line.includes("address-of-another-attempt"))).toEqual(["not declared: Every platform, route linked, probe address-of-another-attempt: the candidate is without returned address"]);
  });

  test("ends in time for a sign-in that nobody can stop", async () => {
    const { bridge } = candidateOf();
    const unstoppable = { ...candidateOf(), bridge: { ...bridge, signIn: () => Effect.uninterruptible(Effect.never) } };
    expect(await problemsOf(unstoppable, Duration.millis(200))).toEqual(["no page of the sign-in, and the probe did not end within 10.6 s"]);
  });

  test("keeps the rest of the report if returned throws", async () => {
    const throwing = candidateOf({}, { returned: () => { throw new Error("no such page"); } });
    const { lines } = await Effect.runPromise(conformance(throwing, readContract(readFileSync(contractFile, "utf8")), readSuites(casesFolder), { only: ["LINE"], now: Date.now(), longest: Duration.seconds(8) }));
    expect(lines.filter((line) => line.includes("address-of-another-attempt"))).toEqual([expect.stringMatching(/^FAIL Every platform, route linked, probe address-of-another-attempt: .*no such page/u)]);
  });

  test("fails a bridge that names a page and offers none", async () => {
    const { bridge } = candidateOf();
    expect(await problemsOf({ ...candidateOf(), bridge: { ...bridge, signIn: () => Effect.never } }, Duration.millis(200))).toEqual(["no page of the sign-in: no answer came within 0.2 s"]);
  });
});
