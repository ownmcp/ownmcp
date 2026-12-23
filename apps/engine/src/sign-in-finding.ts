import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Finding } from "@ownmcp/core/connect";
import { type CompiledRecipe, normalizeOrigin } from "@ownmcp/format/document";
import type { Comparison, Person } from "@ownmcp/mirror/fence";
import { Brand, DateTime } from "effect";
import type { AccountLease, SignInReport, SignInWindow } from "./dispatch.ts";

export type Stranger = { readonly account: string } & Brand.Brand<"Stranger">;

const stranger = Brand.nominal<Stranger>();

export type SignInEvidence = { readonly person: Person; readonly other: Stranger; readonly window: SignInWindow };

export type SignInFinding = Finding<SignInEvidence>;

export type Reports = ReadonlyMap<string, SignInReport>;

const unverified: CatalogError = { _tag: "AccountIdentityUnverified" };

const unknown = (error: CatalogError): SignInFinding => ({ _tag: "Unknown", error });

const probeOf = ({ document }: CompiledRecipe) => document.operations[document.auth.probe];

export const signInOrigin = (recipe: CompiledRecipe) => normalizeOrigin(probeOf(recipe)?.origin ?? "") ?? "";

const personIn = (recipe: CompiledRecipe, reports: Reports, subject: string): Person => ({
  scope: { recipe: recipe.document.id, origin: signInOrigin(recipe), selector: probeOf(recipe)?.subject ?? "" },
  subject,
  bindings: [...reports].flatMap(([origin, report]) => (report._tag === "Subject" ? [{ origin, subject: report.subject }] : [])),
});

export const foundIn = (recipe: CompiledRecipe, reports: Reports): SignInFinding => {
  const report = reports.get(signInOrigin(recipe));
  switch (report?._tag) {
    case "Subject":
      return { _tag: "Expected", person: personIn(recipe, reports, report.subject) };
    case "SignedOut":
      return { _tag: "Nobody" };
    case "Checkpoint":
      return unknown({ _tag: "AccountCheckpoint" });
    case "Denied":
      return unknown({ _tag: "RequestDenied" });
    case "Changed":
      return unknown({ _tag: "UpstreamChanged" });
    case "Throttled":
      return unknown({ _tag: "Cooldown", until: DateTime.makeUnsafe(report.until), untilOrigin: "provider" });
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
