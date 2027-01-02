import { createHash } from "node:crypto";
import { issuing } from "@ownmcp.dev/browser/authoring/names";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Option, Schema } from "effect";

const Cookie = Schema.Struct({ name: Schema.String, value: Schema.String, domain: Schema.String, path: Schema.String, httpOnly: Schema.Boolean });

type Cookie = typeof Cookie.Type;

const Kept = Schema.decodeUnknownOption(Schema.Struct({ cookies: Schema.Array(Cookie) }));

export type SignInsKept = ReadonlyMap<string, string>;

const signsIn = (name: string) => issuing.test(name) && !/[cx]srf/iu.test(name);

const reaches = (domain: string, host: string) => {
  const named = domain.replace(/^\./u, "");
  return host === named || (domain.startsWith(".") && host.endsWith(`.${named}`));
};

export const signInKept = ({ document: { auth }, origins }: Pick<CompiledRecipe, "document" | "origins">) => {
  const derived = new Set([auth, ...Object.values(auth.origins ?? {})].flatMap((at) => Object.values(at.derived ?? {}).map(({ cookie }) => cookie)));
  const keptAt = (cookies: ReadonlyArray<Cookie>, origin: string) => {
    const sent = cookies.filter(({ domain }) => reaches(domain, new URL(origin).hostname));
    const signing = sent.filter(({ name, httpOnly }) => httpOnly || derived.has(name) || signsIn(name));
    const rows = (signing.length === 0 ? sent : signing).map(({ domain, path, name, value }) => JSON.stringify([domain, path, name, value])).sort();
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  };
  return (answer: unknown): SignInsKept | undefined => Option.getOrUndefined(Option.map(Kept(answer), ({ cookies }) => new Map([...origins.keys()].map((origin) => [origin, keptAt(cookies, origin)] as const))));
};
