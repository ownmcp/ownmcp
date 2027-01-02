import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Finding } from "@ownmcp.dev/core/connect";
import { type CompiledRecipe, normalizeOrigin, probePartsOf } from "@ownmcp.dev/format/document";
import { signInDigest } from "@ownmcp.dev/format/registry";
import type { Comparison, Person } from "@ownmcp.dev/mirror/fence";
import { Brand, DateTime } from "effect";
import type { AccountLease, SignInRefusal, SignInReport, SignInWindow } from "./dispatch.ts";
import type { OpenStep } from "./stepping.ts";

export type Stranger = { readonly account: string } & Brand.Brand<"Stranger">;

const stranger = Brand.nominal<Stranger>();

export type SignInEvidence = { readonly person: Person; readonly other: Stranger; readonly window: SignInWindow; readonly offer: OpenStep };

export type SignInFinding = Finding<SignInEvidence>;

export type Reports = ReadonlyMap<string, SignInReport>;

const unverified: CatalogError = { _tag: "AccountIdentityUnverified" };

const unknown = (error: CatalogError): SignInFinding => ({ _tag: "Unknown", error });

export const signInOrigin = ({ document }: CompiledRecipe) => normalizeOrigin(document.operations[document.auth.probe]?.origin ?? "") ?? "";

const scopeIn = (recipe: CompiledRecipe): Person["scope"] => {
  const origin = signInOrigin(recipe);
  const parts = probePartsOf(recipe, origin);
  return { recipe: recipe.document.id, origin, selector: parts?.subject ?? "", probe: signInDigest(recipe) };
};

const personIn = (recipe: CompiledRecipe, sameId: ReadonlyArray<string>, reports: Reports, subject: string): Person => ({
  scope: scopeIn(recipe),
  sameId,
  subject,
  bindings: [...reports].flatMap(([origin, report]) => (report._tag === "Subject" ? [{ origin, subject: report.subject }] : [])),
});

export const needsNoSignIn = ({ document }: CompiledRecipe) => document.auth.kind === "anonymous";

export const withoutSignIn = (recipe: CompiledRecipe, sameId: ReadonlyArray<string>): SignInFinding => ({
  _tag: "Expected",
  person: { scope: { recipe: recipe.document.id, origin: "", selector: "", probe: signInDigest(recipe) }, sameId, subject: "", bindings: [] },
});

export const refusedWith = (refusal: SignInRefusal): CatalogError => (refusal._tag === "Denied" ? { _tag: "RequestDenied" } : { _tag: "Cooldown", until: DateTime.makeUnsafe(refusal.until), untilOrigin: refusal.untilOrigin });

export const foundIn = (recipe: CompiledRecipe, sameId: ReadonlyArray<string>, reports: Reports): SignInFinding => {
  const report = reports.get(signInOrigin(recipe));
  switch (report?._tag) {
    case "Subject":
      return { _tag: "Expected", person: personIn(recipe, sameId, reports, report.subject) };
    case "SignedOut":
      return { _tag: "Nobody" };
    case "Checkpoint":
      return unknown({ _tag: "AccountCheckpoint" });
    case "Changed":
      return unknown({ _tag: "UpstreamChanged" });
    case "Denied":
    case "Throttled":
      return unknown(refusedWith(report));
    case "NoSubject":
    case undefined:
      return unknown(unverified);
  }
};

export const besideSaved = (account: string, finding: SignInFinding, comparison: Comparison): SignInFinding => {
  if (finding._tag !== "Expected" || comparison === "same") return finding;
  return comparison === "other" ? { _tag: "Other", other: stranger({ account }) } : unknown(unverified);
};

export const strangerRemoved = ({ forget }: Pick<AccountLease["Service"], "forget">, { account }: Stranger) => forget(account);
