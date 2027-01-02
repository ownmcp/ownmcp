import type { Recognized } from "./author.ts";
import type { PersonAnswer } from "./dispatch.ts";
import type { SignInFinding } from "./sign-in-finding.ts";

const clear: Recognized = { _tag: "Clear" };

export const judgedAt = ({ report, known, isSameSignIn }: PersonAnswer, atSignIn?: SignInFinding["_tag"]): Recognized => {
  if (report === undefined || report._tag === "Denied") return { _tag: "Unanswered" };
  if (report._tag === "Throttled") return { _tag: "Waits", until: report.until, untilOrigin: report.untilOrigin };
  if (report._tag === "Subject") {
    const person = atSignIn ?? (known === undefined ? "Unknown" : known === report.subject ? "Expected" : "Other");
    if (person === "Expected") return clear;
    if (person === "Other") return { _tag: "Other" };
  }
  return isSameSignIn ? clear : { _tag: "NewSignIn" };
};

const byWeight = ["Other", "Unanswered", "NewSignIn"] as const satisfies ReadonlyArray<Recognized["_tag"]>;

export const foremost = (judged: ReadonlyArray<Recognized>): Recognized => {
  const [longest] = judged.flatMap((each) => (each._tag === "Waits" ? [each] : [])).toSorted((one, other) => other.until - one.until);
  return longest ?? byWeight.flatMap((tag) => judged.filter(({ _tag }) => _tag === tag))[0] ?? clear;
};
