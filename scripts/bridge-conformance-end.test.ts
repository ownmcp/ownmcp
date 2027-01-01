import { describe, expect, test } from "bun:test";
import { Duration, Effect, Exit, Scope, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate } from "../fixtures/chat/case.ts";
import type { Connection } from "../packages/bridge-sdk/connect.ts";
import { type Bridge, ChatError, type Host } from "../packages/bridge-sdk/index.ts";
import type { WriteOutcome } from "../packages/bridge-sdk/post.ts";
import { probeReport } from "./bridge-conformance.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { withinTurns } from "../fixtures/chat/time.ts";

const connecting = (connect: Bridge["connect"]): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, connect } });

const reportOf = (candidate: Candidate) => Effect.runPromise(probeReport(candidate, "linked", { longest: Duration.seconds(8) }, endProbes));

const answering = (change: (outcome: WriteOutcome) => WriteOutcome) =>
  connecting((host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), ({ post, ...connection }): Connection => ({ ...connection, ...(post === undefined ? {} : { post: (request) => Effect.map(post(request), change) }) })));

const failing = (...problems: ReadonlyArray<readonly [string, string]>) => ({ lines: problems.map(([name, problem]) => `FAIL Every platform, route linked, probe ${name}: ${problem}`), failures: problems.length });

const [upload, message, download, later] = ["end-during-an-upload", "end-during-a-message", "end-during-a-download", "calls-after-the-end"] as const;

const inAnUpload = "an end in the second chunk of a file";

const inAMessage = "an end while a message waits for its answer";

const inADownload = "an end in the middle of a download";

const ending = (atItsEnd: (host: Host) => Effect.Effect<unknown>) => connecting((host, checkpoints) => Effect.andThen(Effect.addFinalizer(() => atItsEnd(host)), chatBridge.connect(host, checkpoints)));

const slow = ending(() => withinTurns(Effect.never, Duration.seconds(12)));

const leaving = ending((host) => Effect.promise(() => host.fetch("https://chat.invented.example/chat?id=logout")));

const cutting = connecting((host, checkpoints) =>
  Effect.map(chatBridge.connect(host, checkpoints), ({ download, ...connection }): Connection => ({
    ...connection,
    ...(download === undefined ? {} : { download: (request) => Effect.map(download(request), ({ size: _, sha256: __, content, ...known }) => ({ ...known, content: Stream.catch(content, () => Stream.empty) })) }),
  })),
);

describe.concurrent("the end of a connection", () => {
  test("stops an upload, a message and a download of the invented bridge", async () => {
    expect(await reportOf(defaultCandidate)).toEqual({ lines: [], failures: 0 });
  });

  test("asks nothing of a service that nobody is connected to", async () => {
    let isOver = false;
    const silent: Candidate = {
      ...ending(() => Effect.sync(() => void (isOver = true))),
      stage: (given) => Effect.map(defaultCandidate.stage(given), (stage) => ({ ...stage, play: (happening) => (isOver ? Effect.never : stage.play(happening)) })),
    };
    expect(await Effect.runPromise(probeReport(silent, "linked", { longest: Duration.seconds(8) }, endProbes.filter(({ name }) => name === later)))).toEqual({ lines: [], failures: 0 });
  });

  test("fails for a bridge that goes on after it", async () => {
    const scopes: Array<Scope.Closeable> = [];
    const outliving = connecting((host, checkpoints) =>
      Effect.gen(function* () {
        const own = yield* Scope.make();
        scopes.push(own);
        return yield* Effect.provideService(chatBridge.connect(host, checkpoints), Scope.Scope, own);
      }),
    );
    const report = await reportOf(outliving);
    await Promise.all(scopes.map((scope) => Effect.runPromise(Scope.close(scope, Exit.void))));
    expect(report).toEqual(
      failing(
        [upload, `${inAnUpload}: post answered {"_tag":"Submitted","request":"write-1"}, and only Rejected is right`],
        [upload, `${inAnUpload}: the bridge called the service 3 times after the end began, and only 0 is right`],
        [upload, `${inAnUpload}: the service has 1 messages, and only 0 is right`],
        [message, `${inAMessage}: post answered {"refused":"no answer came within 8 s"}, and only Unknown is right`],
        [download, `${inADownload}: the download goes on`],
        [download, `${inADownload}: 2 requests are open after the end, and only 0 is right`],
        [later, "lookup after the end: it ended with null and no failure, and only a BridgeFailure is right"],
        ...["post", "upload", "edit", "deletion"].map((name) => [later, `${name} after the end: it answered {"_tag":"Submitted","request":"write-of-${name}"}, and only Rejected with Transport is right`] as const),
        [later, "calls after the end: the bridge called the service 12 times, and only 0 is right"],
        [later, "edit write-of-edit: the service accepted it, and no MessageEdited arrived"],
        [later, "delete write-of-deletion: the service accepted it, and no MessageDeleted arrived"],
      ),
    );
  });

  test("fails for a bridge that calls the service as it ends", async () => {
    expect(await reportOf(leaving)).toEqual(failing(...([[upload, inAnUpload], [message, inAMessage], [download, inADownload]] as const).map(([name, when]) => [name, `${when}: the bridge called the service 1 times after the end began, and only 0 is right`] as const)));
  });

  test("fails for a bridge whose end takes 12 s", async () => {
    expect(await reportOf(slow)).toEqual(failing(...([[upload, inAnUpload], [message, inAMessage], [download, inADownload], [later, "an end before a call"]] as const).map(([name, when]) => [name, `${when}: the connection did not end within 10 s`] as const)));
  });

  test("fails for a bridge that gives the first half of a file as the whole one", async () => {
    expect(await reportOf(cutting)).toEqual(failing([download, `${inADownload}: it ended with 150 bytes and no failure, and only a BridgeFailure is right`]));
  });

  test("fails for a bridge that does not know whether an upload was sent", async () => {
    const unsure = answering((outcome) => (outcome._tag === "Rejected" ? { _tag: "Unknown", request: outcome.request } : outcome));
    expect(await reportOf(unsure)).toEqual(
      failing(
        [upload, `${inAnUpload}: post answered {"_tag":"Unknown","request":"write-1"}, and only Rejected is right`],
        ...["post", "upload"].map((name) => [later, `${name} after the end: it answered {"_tag":"Unknown","request":"write-of-${name}"}, and only Rejected with Transport is right`] as const),
      ),
    );
  });

  test("fails for a bridge that calls a message unsent after it has left", async () => {
    const calm = answering((outcome) => (outcome._tag === "Unknown" ? { _tag: "Rejected", request: outcome.request, reason: new ChatError.Transport({ retry: "retry" }) } : outcome));
    expect(await reportOf(calm)).toEqual(failing([message, `${inAMessage}: post answered {"_tag":"Rejected","request":"write-1","reason":{"_tag":"Transport","retry":"retry"}}, and only Unknown is right`]));
  });
});
