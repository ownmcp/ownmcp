import type { ExecutorFailure, Proof, Rejected, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Effect } from "effect";
import type { SignInReport } from "./dispatch.ts";

const rejections = { SignedOut: "SignedOut", AccountCheckpoint: "Checkpoint", RequestDenied: "Denied", UpstreamChanged: "Changed", NotFound: "Changed" } as const satisfies { readonly [error in Rejected["error"]]: SignInReport["_tag"] };

const proven = (proof: Proof): SignInReport => (proof._tag === "Subject" && proof.subject !== undefined && proof.subject !== "" ? { _tag: "Subject", subject: proof.subject } : { _tag: "NoSubject" });

const refused = (failure: ExecutorFailure): SignInReport | undefined => {
  if (failure._tag === "CeilingReached") return { _tag: "Changed" };
  if (failure._tag === "CoolingDown") return { _tag: "Throttled", until: failure.until, untilOrigin: failure.untilOrigin };
  if (failure._tag !== "ProofFailed") return undefined;
  switch (failure.failure._tag) {
    case "Throttled":
      return { _tag: "Throttled", until: failure.failure.until, untilOrigin: failure.failure.untilOrigin };
    case "Rejected":
      return failure.failure.cooldown === undefined ? { _tag: rejections[failure.failure.error] } : { _tag: "Throttled", ...failure.failure.cooldown };
    case "Redirected":
    case "UpstreamChanged":
      return { _tag: "Changed" };
    case "ReplyLost":
      return undefined;
  }
};

export const reported = (proof: Effect.Effect<Proof, ExecutorFailure>, unavailable: SessionUnavailable): Effect.Effect<SignInReport, SessionUnavailable> =>
  Effect.matchEffect(proof, {
    onSuccess: (found) => Effect.succeed(proven(found)),
    onFailure: (failure) => {
      const report = refused(failure);
      return report === undefined ? Effect.fail(unavailable) : Effect.succeed(report);
    },
  });
