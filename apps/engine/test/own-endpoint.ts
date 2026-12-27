import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const ownHome = (home = "") => {
  if (![tmpdir(), "/tmp"].some((root) => home.startsWith(path.join(root, path.sep)))) throw new Error("A test engine needs a HOME in the folder for temporary files.");
  return home;
};

export const ownRuntime = (home: string) => {
  const runtime = path.join(home, "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  return runtime;
};

export const ownPipe = (home: string) => `ownmcp-test-${createHash("sha256").update(home).digest("hex").slice(0, 16)}`;

export const withOwnEndpoint: readonly string[] = process.platform === "darwin" ? [] : ["--preload", path.join(import.meta.dir, "own-endpoint-preload.ts")];
