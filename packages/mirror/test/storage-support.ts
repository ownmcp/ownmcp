import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import { Carrier } from "../carrier.ts";
import { keyFor } from "../credential.ts";
import { copyOf } from "../migrate.ts";
import { mirrorMigrations } from "../mirror.ts";
import { published, selected } from "../rotation.ts";
import { exported } from "../snapshot.ts";
import { type MirrorRoot, type PageReader, pagesOf, type Root } from "../storage.ts";
import { open } from "../store.ts";
import { seeded, storeFile, type Vault } from "./lifetime-support.ts";
import { carrier } from "./support.ts";

export const storeName = "mirror.db";

export const refs = [
  ["a", "g1"],
  ["a", "g2"],
  ["b", "g1"],
] as const;

export const lifetimes: Readonly<Record<string, string>> = { a: "g1", b: "g1" };

export const mirrorRootOf = (installation: string): MirrorRoot => ({ kind: "mirror", path: path.join(installation, "mirror"), storeName });

export const rootsOf = (installation: string): ReadonlyArray<Root> => [
  mirrorRootOf(installation),
  { kind: "profile", path: path.join(installation, "profile") },
  { kind: "staging", path: path.join(installation, "staging") },
  { kind: "media", path: path.join(installation, "media") },
];

export const selectedIn = (mirror: string) => (account: string) => Effect.map(selected(path.join(mirror, account)), (selector) => selector?.generation ?? lifetimes[account]);

export const secret = new Uint8Array(32).map((_, index) => (index * 11 + 5) & 0xff);

export const migrationCopyOf = (mirror: string, account: string, generation: string) => copyOf(storeFile(mirror, account, generation));

export const installed = (installation: string, placed: { readonly media?: string; readonly staging?: string } = {}) =>
  Effect.gen(function* () {
    const mirror = path.join(installation, "mirror");
    yield* seeded(mirror, refs);
    yield* published(path.join(mirror, "a"), { generation: "g1", file: path.join("g1", storeName) });
    writeFileSync(path.join(mirror, "a", "selector.json.staged"), JSON.stringify({ generation: "g2", file: path.join("g2", storeName) }));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
        const sql = yield* open({ path: storeFile(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations });
        yield* exported(sql, migrationCopyOf(mirror, "a", "g1"), key);
      }),
    );
    const placedAt = (kind: "profile" | "staging" | "media") => {
      const target = kind === "profile" ? undefined : placed[kind];
      if (target === undefined) return path.join(installation, kind);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, path.join(installation, kind));
      return target;
    };
    for (const [kind, files] of [
      ["profile", { "Default/Preferences": "{}", "Default/Cookies": "cookie bytes" }],
      ["staging", { "download-1.part": "x".repeat(5000) }],
      ["media", { "photo-1.jpg": "y".repeat(9000) }],
    ] as const) {
      const directory = placedAt(kind);
      for (const [name, body] of Object.entries(files)) {
        const file = path.join(directory, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
    }
  });

export const pageReader =
  (mirror: string, vault: Vault): PageReader =>
  (account, generation) =>
    Effect.scoped(Effect.flatMap(open({ path: storeFile(mirror, account, generation), key: vault.keys.get(`${account}/${generation}`), identity: account, generation: "retained", migrations: mirrorMigrations }), pagesOf)).pipe(
      Effect.provideService(Carrier, carrier),
      Effect.provide(Reactivity.layer),
      Effect.orElseSucceed(() => undefined),
    );

export const treeHashes = (directory: string) => {
  const hashes: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current).toSorted()) {
      const file = path.join(current, name);
      const stats = lstatSync(file);
      if (stats.isDirectory()) walk(file);
      else if (stats.isFile()) hashes[path.relative(directory, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  if (existsSync(directory)) walk(directory);
  return hashes;
};
