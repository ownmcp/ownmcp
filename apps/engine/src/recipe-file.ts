import fs from "node:fs/promises";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { traceOf } from "@ownmcp.dev/core/log";
import { RegistryEntry } from "@ownmcp.dev/format/registry";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { Data, Effect, Schema } from "effect";
import { isAbsent } from "./staged-file.ts";
import { system } from "./system.ts";

const Held = Schema.Struct({ line: Schema.Int, withdrawn: Schema.Boolean, entry: RegistryEntry });

const Site = Schema.Struct({ id: Schema.String, name: Schema.String, tools: Schema.Record(Schema.String, Schema.Literals(["read", "write"])), held: Held });

const Bridge = Schema.Struct({ id: Schema.String, version: Schema.String, withdrawn: Schema.Boolean });

const RecipeCopy = Schema.Struct({ format: Schema.Literal(1), line: Schema.Int, sites: Schema.Array(Site), bridges: Schema.optionalKey(Schema.Array(Bridge)) });

export type Held = typeof Held.Type;

export type Site = typeof Site.Type;

export type RecipeCopy = typeof RecipeCopy.Type;

export const noCopy: RecipeCopy = { format: 1, line: 0, sites: [] };

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(RecipeCopy));

const encode = Schema.encodeSync(Schema.fromJsonString(RecipeCopy));

export const recipeFileIn = (installation: string) => path.join(installation, "recipes.json");

class CopyUnread extends Data.TaggedError("CopyUnread")<{ readonly cause: unknown }> {}

export const readCopy = (installation: string): Effect.Effect<RecipeCopy> =>
  Effect.tryPromise({ try: () => fs.readFile(recipeFileIn(installation), "utf8"), catch: (cause) => new CopyUnread({ cause }) }).pipe(
    Effect.flatMap(decode),
    Effect.catch((error) => (error._tag === "CopyUnread" && isAbsent(error.cause) ? Effect.succeed(noCopy) : Effect.as(Effect.logWarning(`The integrations in ${recipeFileIn(installation)} cannot be read, so OwnMCP loads them again: ${traceOf(error)}.`), noCopy))),
  );

const written = async (file: string, text: string) => {
  const staged = `${file}.partial`;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const handle = await fs.open(staged, "w", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(staged, file);
  } catch (error) {
    await fs.rm(staged, { force: true });
    throw error;
  }
  if (system === "win32") return;
  const folder = await fs.open(path.dirname(file), "r");
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
};

export const writeCopy = (installation: string, copy: RecipeCopy): Effect.Effect<void, CatalogError> =>
  Effect.uninterruptible(Effect.tryPromise({ try: () => written(recipeFileIn(installation), encode(copy)), catch: (error): CatalogError => fullOf("the list of integrations", installation, error) ?? { _tag: "NotSaved" } }));
