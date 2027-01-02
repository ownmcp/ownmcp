import { describe, expect, test } from "bun:test";
import { Duration, Effect, Option } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate } from "../fixtures/chat/case.ts";
import type { Bridge } from "../packages/bridge-sdk/index.ts";
import { resendWatch, runCase } from "./bridge-conformance.ts";
import { turnsOf, withinTurns } from "./bridge-conformance-time.ts";

const longest = Duration.seconds(1);

const standsStillFor = (time: Duration.Duration) => void setTimeout(() => Bun.sleepSync(Duration.toMillis(time) + 200), 0);

const candidateWith = (connect: Bridge["connect"]): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, connect } });

const posting: BridgeCase = {
  id: "invented",
  rule: "Every message has its `thread`, in every state.",
  self: "person-1",
  starts: "linked",
  changeKinds: [],
  steps: [{ engine: { _tag: "Post", id: "write-1", chat: "chat-1", text: "An invented text" } }, { answer: { _tag: "Submitted", request: "write-1" } }],
};

const problemsWith = (candidate: Candidate) => Effect.runPromise(Effect.map(runCase(candidate, posting, "linked", longest), ({ problems }) => problems));

describe("a process that stands still for longer than a limit", () => {
  test("still gives a right bridge its time to connect", async () => {
    const interrupted = candidateWith((host, checkpoints) => Effect.tap(chatBridge.connect(host, checkpoints), () => Effect.sync(() => standsStillFor(longest))));
    expect(await problemsWith(interrupted)).toEqual([]);
  });

  test("still finds the second send of a bridge", async () => {
    const eager = candidateWith((host, checkpoints) =>
      Effect.map(chatBridge.connect(host, checkpoints), ({ post, ...connection }) => ({
        ...connection,
        ...(post === undefined
          ? {}
          : {
              post: (request) =>
                Effect.tap(post(request), () =>
                  Effect.sync(() => {
                    setTimeout(() => void Effect.runFork(post(request)), 50);
                    standsStillFor(resendWatch);
                  }),
                ),
            }),
      })),
    );
    expect(await problemsWith(eager)).toEqual(["the case asked for 1 writes, and 2 reached the service"]);
  });
});

describe("a time in turns", () => {
  test("ends what never ends", async () => {
    expect(await Effect.runPromise(withinTurns(Effect.never, Duration.millis(300)))).toEqual(Option.none());
  });

  test.each([
    ["a limit", withinTurns(Effect.never, Duration.millis(450))],
    ["a watch", turnsOf(Duration.millis(450))],
  ])("lasts at least its time as %s", async (_, lasting) => {
    const began = performance.now();
    await Effect.runPromise(Effect.asVoid(lasting));
    expect(performance.now() - began).toBeGreaterThanOrEqual(445);
  });
});
