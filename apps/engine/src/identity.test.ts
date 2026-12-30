import { expect, test } from "bun:test";
import { CeilingReached, type ExecutorFailure, OriginDenied, type Proof, ProofFailed, Redirected, Rejected, ReplyLost, SessionChanged, SessionUnavailable, Throttled, UpstreamChanged } from "@ownmcp.dev/core/executor";
import { Effect, Logger } from "effect";
import { reported } from "./identity.ts";

const operation = "session";

const rejected = (error: Rejected["error"]) => new ProofFailed({ failure: new Rejected({ operation, error }) });

const reportOf = (proof: Effect.Effect<Proof, ExecutorFailure>) => Effect.runSync(Effect.match(reported(proof, new SessionUnavailable({ account: "a" })), { onSuccess: (report) => ({ ...report }), onFailure: ({ _tag }) => _tag }));

test("each answer of a site gives its own report, and a request without an answer gives none", () => {
  const found = (subject: string | undefined) => reportOf(Effect.succeed({ _tag: "Subject", subject }));
  const failed = (failure: ExecutorFailure) => reportOf(Effect.fail(failure));
  expect({
    subject: found("a"),
    noSubject: found(undefined),
    emptySubject: found(""),
    signedOut: failed(rejected("SignedOut")),
    checkpoint: failed(rejected("AccountCheckpoint")),
    denied: failed(rejected("RequestDenied")),
    changed: [rejected("UpstreamChanged"), new ProofFailed({ failure: new UpstreamChanged({ operation }) }), new ProofFailed({ failure: new Redirected({ operation }) }), new CeilingReached({ operation, ceiling: "body" })].map(failed),
    throttled: (["provider", "core"] as const).map((untilOrigin) => failed(new ProofFailed({ failure: new Throttled({ operation, until: 7, untilOrigin, zeroEffect: true }) }))),
    unanswered: [new SessionChanged({ account: "a" }), new SessionUnavailable({ account: "a" }), new OriginDenied({ operation }), new ReplyLost({ operation }), new ProofFailed({ failure: new ReplyLost({ operation }) })].map(failed),
  }).toEqual({
    subject: { _tag: "Subject", subject: "a" },
    noSubject: { _tag: "NoSubject" },
    emptySubject: { _tag: "NoSubject" },
    signedOut: { _tag: "SignedOut" },
    checkpoint: { _tag: "Checkpoint" },
    denied: { _tag: "Denied" },
    changed: Array.from({ length: 4 }, () => ({ _tag: "Changed" })),
    throttled: [
      { _tag: "Throttled", until: 7, untilOrigin: "provider" },
      { _tag: "Throttled", until: 7, untilOrigin: "core" },
    ],
    unanswered: Array.from({ length: 5 }, () => "SessionUnavailable"),
  });
});

test("the subject of an answer stays out of the log", async () => {
  const lines: Array<string> = [];
  const logger = Logger.layer([Logger.make(({ message }) => void lines.push(String(message)))]);
  const report = await Effect.runPromise(Effect.provide(reported(Effect.succeed({ _tag: "Subject", subject: "person-4711" }), new SessionUnavailable({ account: "a" })), logger));
  expect({ report, lines }).toEqual({ report: { _tag: "Subject", subject: "person-4711" }, lines: [] });
});
