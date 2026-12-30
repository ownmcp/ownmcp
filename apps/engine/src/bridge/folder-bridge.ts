import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { Effect } from "effect";

const entryIn = (root: string) => path.join(root, "bridge.ts");

export const folderBridge = ({ root }: { readonly root: string }): Effect.Effect<Bridge> => Effect.promise(async () => (await import(Bun.pathToFileURL(entryIn(root)).href)).default);

export const folderBridgesIn = (installation: string): Effect.Effect<ReadonlyMap<string, string>> => {
  const parent = path.join(installation, "folder-bridges");
  return Effect.map(
    Effect.orElseSucceed(
      Effect.try(() => readdirSync(parent)),
      () => [],
    ),
    (names) => new Map(names.map((name) => [name, path.join(parent, name)] as const).filter(([, root]) => existsSync(entryIn(root)))),
  );
};
