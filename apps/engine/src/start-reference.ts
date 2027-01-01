import { createHash } from "node:crypto";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AttemptResult } from "@ownmcp.dev/core/connect";
import type { Fence, StartResult } from "@ownmcp.dev/mirror/fence";
import { Clock, Duration, Effect } from "effect";

export type StartReference = { readonly attempt: string; readonly caller: string; readonly arguments: string };

export const keptFor = Duration.toMillis(Duration.seconds(600));

const firstUseWithin = Duration.toMillis(Duration.seconds(600));

const aheadWithin = Duration.toMillis(Duration.seconds(60));

export const argumentsOf = (target: { readonly account: string } | { readonly integration: string; readonly site?: string | undefined; readonly label?: string | undefined }) =>
  createHash("sha256")
    .update(JSON.stringify("account" in target ? ["repair", target.account] : ["add", target.integration, target.site ?? null, target.label ?? null]))
    .digest("hex");

export const idOf = (attempt: string) => attempt.toLowerCase();

export const issuedAt = (attempt: string) => Number.parseInt(attempt.replaceAll("-", "").slice(0, 12), 16);

export const firstUse = (attempt: string, now: number) => {
  const issued = issuedAt(attempt);
  if (now - issued > firstUseWithin) return "late";
  return issued - now > aheadWithin ? "early" : "in time";
};

const withoutForeignText = (error: CatalogError): CatalogError => {
  if (error._tag !== "InputInvalid") return error;
  const [first, ...others] = error.details.filter(({ origin }) => origin === "core");
  return { ...error, details: [first ?? { origin: "core", text: "This sign-in failed. Start a new one." }, ...others] };
};

export const storedResult = (result: AttemptResult): StartResult => (result._tag === "Failed" ? { _tag: "Failed", error: withoutForeignText(result.error) } : result);

export const startsCleared = (fence: Fence) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.ignore(fence.startsLeft(now - Math.max(keptFor, firstUseWithin))));
