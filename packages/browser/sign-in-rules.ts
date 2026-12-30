import { type Redacted, Schema } from "effect";
import { Paused, type Unread } from "./paused.ts";

export class SignInEnded extends Schema.TaggedError<SignInEnded>()("SignInEnded", {
  reason: Schema.Literals(["noAnswer", "notOpen", "failed", "leadsElsewhere", "factorSetup", "cancelled", "noKey", "badAddress", "closed", "chromeEnded"]),
  status: Schema.optionalKey(Schema.Number),
}) {}

export type Answer =
  | { readonly act: "goOn" }
  | { readonly act: "stay" }
  | { readonly act: "refuse"; readonly end?: SignInEnded }
  | { readonly act: "take"; readonly address: Redacted.Redacted<string> };

const goOn: Answer = { act: "goOn" };

const refuse: Answer = { act: "refuse" };

const endWith = (reason: SignInEnded["reason"], status?: number): Answer => ({ act: "refuse", end: new SignInEnded({ reason, ...(status === undefined ? {} : { status }) }) });

const isDocument = ({ type }: Paused | Unread) => type === undefined || type === "Document";

export const unjudged = (paused: Paused | Unread): Answer => (isDocument(paused) ? endWith("badAddress") : refuse);

export const signInRules = () => {
  let first = true;
  let signedIn = false;
  let factorShown = false;

  const redirected = (paused: Paused, leads: NonNullable<Paused["leads"]>): Answer => {
    if (leads.to === "app") return { act: "take", address: leads.address };
    if (leads.to === "nowhere") return unjudged(paused);
    if (paused.at === "launch" && leads.to === "signInPage") {
      if (signedIn && factorShown) return endWith("cancelled");
      if (!factorShown) signedIn = false;
    }
    if (leads.to === "launch") signedIn = true;
    return goOn;
  };

  const refusedPage = ({ at, method, follows }: Paused, status: number, opensFirst: boolean): Answer => {
    if (signedIn && at === "launch") return status >= 500 ? endWith("failed", status) : endWith("noKey");
    if (opensFirst) return endWith("notOpen", status);
    if (method === "POST" && status >= 400) return endWith("failed", status);
    if (method === "POST" || follows) return endWith(at === "factorSetup" ? "factorSetup" : "leadsElsewhere");
    return { act: "stay" };
  };

  return (paused: Paused | Unread): Answer => {
    if (!(paused instanceof Paused) || paused.at === "unreadable") return unjudged(paused);
    if (paused.at === "elsewhere") return goOn;
    if (paused.workerScript) return refuse;
    const document = isDocument(paused);
    const opensFirst = document && first;
    if (document) first = false;
    if (paused.broke !== undefined) return document ? endWith("noAnswer") : goOn;
    if (paused.leads !== undefined) return redirected(paused, paused.leads);
    if (paused.status === undefined) return unjudged(paused);
    if (!document) return goOn;
    if (paused.at === "secondFactor") {
      factorShown = true;
      return goOn;
    }
    return paused.at === "signIn" && !signedIn ? goOn : refusedPage(paused, paused.status, opensFirst);
  };
};
