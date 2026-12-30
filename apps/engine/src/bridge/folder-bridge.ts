import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { Effect } from "effect";

export const folderBridge = ({ root }: { readonly root: string }): Effect.Effect<Bridge> => Effect.promise(async () => (await import(pathToFileURL(path.join(root, "bridge.ts")).href)).default);
