import { createHash } from "node:crypto";
import { issuing } from "@ownmcp.dev/browser/authoring/names";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Option, Schema } from "effect";

const Kept = Schema.decodeUnknownOption(
  Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.String, path: Schema.String, httpOnly: Schema.Boolean })) }),
);

const signsIn = (name: string) => issuing.test(name) && !/[cx]srf/iu.test(name);

const reaches = (domain: string, host: string) => {
  const named = domain.replace(/^\./u, "");
  return host === named || (domain.startsWith(".") && host.endsWith(`.${named}`));
};

export const signInKept = ({ document: { auth }, origins }: Pick<CompiledRecipe, "document" | "origins">) => {
  const hosts = [...origins.keys()].map((origin) => new URL(origin).hostname);
  const derived = new Set([auth, ...Object.values(auth.origins ?? {})].flatMap((at) => Object.values(at.derived ?? {}).map(({ cookie }) => cookie)));
  return (answer: unknown): string | undefined =>
    Option.getOrUndefined(
      Option.map(Kept(answer), ({ cookies }) => {
        const sent = cookies.filter(({ domain }) => hosts.some((host) => reaches(domain, host)));
        const signing = sent.filter(({ name, httpOnly }) => httpOnly || derived.has(name) || signsIn(name));
        const rows = (signing.length === 0 ? sent : signing).map(({ domain, path, name, value }) => JSON.stringify([domain, path, name, value])).sort();
        return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      }),
    );
};
