import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Data, Effect, Result, Schema } from "effect";
import type { Build } from "../version.ts";
import { codeOf, makeGenerations } from "./generation.ts";
import { PrivateId, PrivateReceipt, PrivateRecord } from "./private-record.ts";

export type PrivateRefusal = "no record" | "unreadable record" | "no profile" | "not tested" | "tested with another app" | "other files" | "unreadable files";

export class PrivateRefused extends Data.TaggedError("PrivateRefused")<{ readonly reason: PrivateRefusal }> {}

export type PrivateBridge = Pick<PrivateReceipt, "authority" | "tools"> & { readonly root: string; readonly generation: string };

const filesAtOnce = 16;

const refused = (reason: PrivateRefusal) => new PrivateRefused({ reason });

const fileOf = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownResult(Schema.fromJsonString(schema), { onExcessProperty: "error" });
  return (file: string, absent: PrivateRefusal, unreadable: PrivateRefusal): Effect.Effect<S["Type"], PrivateRefused> =>
    Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (error) => refused(codeOf(error) === "ENOENT" ? absent : unreadable) }).pipe(Effect.flatMap((text) => Result.match(decode(text), { onFailure: () => Effect.fail(refused(unreadable)), onSuccess: Effect.succeed })));
};

const recordIn = fileOf(PrivateRecord);
const receiptIn = fileOf(PrivateReceipt);

export const privatePlaces = (installation: string, id: string) => {
  const folder = path.join(installation, "private-bridges", id);
  return { record: path.join(folder, "record.json"), root: (generation: string) => path.join(folder, generation), receipt: (generation: string) => path.join(folder, `${generation}.json`) };
};

const namesIn = async (root: string, folder = ""): Promise<readonly string[]> => {
  const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const name = `${folder}${entry.name}`;
      if (entry.isDirectory()) return namesIn(root, `${name}/`);
      if (entry.isFile()) return [name];
      throw new Error(`${name} is neither a file nor a folder.`);
    }),
  );
  return nested.flat();
};

export const filesDigest = (root: string): Effect.Effect<string, PrivateRefused> =>
  Effect.gen(function* () {
    const unreadable = () => refused("unreadable files");
    const names = yield* Effect.tryPromise({ try: () => namesIn(root), catch: unreadable });
    const rows = yield* Effect.forEach(
      names.toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))),
      (name) => Effect.map(Effect.tryPromise({ try: () => fs.readFile(path.join(root, name)), catch: unreadable }), (bytes) => JSON.stringify([name, bytes.byteLength, createHash("sha256").update(bytes).digest("hex")])),
      { concurrency: filesAtOnce },
    );
    return createHash("sha256").update(rows.join("\n")).digest("hex");
  });

export const startablePrivate = ({ installation, build }: { readonly installation: string; readonly build: Build }, id: string): Effect.Effect<PrivateBridge, PrivateRefused> =>
  Effect.gen(function* () {
    if (!Schema.is(PrivateId)(id)) return yield* refused("no record");
    const places = privatePlaces(installation, id);
    const record = yield* recordIn(places.record, "no record", "unreadable record");
    if (record.id !== id) return yield* refused("unreadable record");
    const { selected, previous, authority } = record;
    if (authority === "confined") return yield* refused("no profile");
    const { isInPlace } = makeGenerations(installation);
    const attempt = (generation: string): Effect.Effect<PrivateBridge, PrivateRefused> =>
      Effect.gen(function* () {
        const receipt = yield* receiptIn(places.receipt(generation), "not tested", "not tested");
        if (receipt.generation !== generation || receipt.authority !== authority) return yield* refused("not tested");
        if (receipt.build.target !== build.target || receipt.build.id !== build.id) return yield* refused("tested with another app");
        const root = places.root(generation);
        if (!(yield* Effect.mapError(isInPlace(root), () => refused("unreadable files")))) return yield* refused("unreadable files");
        if ((yield* filesDigest(root)) !== receipt.files) return yield* refused("other files");
        return { root, generation, authority, tools: receipt.tools };
      });
    if (previous === undefined) return yield* attempt(selected);
    return yield* Effect.catch(attempt(selected), (error) => Effect.mapError(attempt(previous), () => error));
  });
