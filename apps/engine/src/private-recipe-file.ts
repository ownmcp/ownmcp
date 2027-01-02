import fs from "node:fs/promises";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { traceOf } from "@ownmcp.dev/core/log";
import { RecipeVersion, RegistryEntry } from "@ownmcp.dev/format/registry";
import { Data, Effect, Exit, Schema } from "effect";
import { writeWhole } from "./recipe-file.ts";
import { isAbsent, keepCopy } from "./staged-file.ts";

const { id, recipe, logo, sameId } = RegistryEntry.fields;

const PublicBase = Schema.Struct({ version: RecipeVersion, digest: Schema.String });

const PrivateVersion = Schema.Struct({ recipe, logo, sameId, base: Schema.optionalKey(PublicBase) });

const KeptVersion = Schema.Struct({ ...PrivateVersion.fields, releasedAt: Schema.Int, shared: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });

const PrivateRecipe = Schema.Struct({
  id,
  name: Schema.String,
  tools: Schema.Record(Schema.String, Schema.Literals(["read", "write"])),
  current: KeptVersion,
  before: Schema.optionalKey(KeptVersion),
  rests: Schema.optionalKey(Schema.Literal(true)),
});

const SwitchedOff = Schema.Struct({ tool: Schema.String, requests: Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.String])) });

const PublicRead = Schema.Struct({ line: Schema.Int, entry: RegistryEntry });

const PrivateFile = Schema.Struct({
  format: Schema.Literal(1),
  recipes: Schema.Array(PrivateRecipe),
  off: Schema.Record(Schema.String, Schema.Array(SwitchedOff)),
  published: Schema.Array(PublicRead),
  lost: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type PrivateVersion = typeof PrivateVersion.Type;

export type KeptVersion = typeof KeptVersion.Type;

export type PrivateRecipe = typeof PrivateRecipe.Type;

export type SwitchedOff = typeof SwitchedOff.Type;

export type PublicRead = typeof PublicRead.Type;

export type PrivateKept = Omit<typeof PrivateFile.Type, "format">;

export type PrivateRead = PrivateKept & { readonly state: "whole" | "damaged" | "unreadable" };

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(PrivateFile));

const encode = Schema.encodeSync(Schema.fromJsonString(PrivateFile));

export const privateFileIn = (installation: string) => path.join(installation, "private-recipes.json");

class FileUnread extends Data.TaggedError("FileUnread")<{ readonly cause: unknown }> {}

export const readPrivate = (installation: string): Effect.Effect<PrivateRead> => {
  const file = privateFileIn(installation);
  return Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause) => new FileUnread({ cause }) }).pipe(
    Effect.flatMap(decode),
    Effect.map(({ format: _, ...kept }): PrivateRead => ({ ...kept, state: "whole" })),
    Effect.catch((error) => {
      if (error._tag === "FileUnread" && isAbsent(error.cause)) return Effect.succeed<PrivateRead>({ recipes: [], off: {}, published: [], state: "whole" });
      return Effect.gen(function* () {
        const copied = error._tag === "FileUnread" ? undefined : yield* Effect.exit(keepCopy(file));
        const state = copied !== undefined && Exit.isSuccess(copied) ? "damaged" : "unreadable";
        yield* Effect.logWarning(`The private recipes in ${file} cannot be read, so their tools are missing${state === "damaged" ? ". A copy of the file stays beside it" : ""}: ${traceOf(error)}.`);
        return { recipes: [], off: {}, published: [], lost: [], state } satisfies PrivateRead;
      });
    }),
  );
};

export const writePrivate = (installation: string, kept: PrivateKept): Effect.Effect<void, CatalogError> => writeWhole(privateFileIn(installation), "the private recipes", encode({ format: 1, ...kept }));
