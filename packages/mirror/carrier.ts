import { lstatSync } from "node:fs";
import path from "node:path";
import { type Carrier as Native, loadCarrier } from "@ownmcp.dev/sqlcipher";
import { Context, Effect, Layer, Schema } from "effect";

export const addonName = "ownmcp-sqlcipher.node";

export const installedAddon = (executable = process.execPath, platform = process.platform) => {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const directory = paths.dirname(executable);
  if (platform === "darwin") return paths.join(directory, "..", "Frameworks", addonName);
  if (platform === "win32") return paths.join(directory, addonName);
  return paths.join(directory, "..", "lib", "ownmcp", addonName);
};

export class CarrierUnavailable extends Schema.TaggedError<CarrierUnavailable>()("CarrierUnavailable", {
  reason: Schema.Literals(["Absent", "Unloadable"]),
  path: Schema.String,
  detail: Schema.String,
}) {}

export class Carrier extends Context.Service<Carrier, Native>()("ownmcp/mirror/Carrier") {}

const unloadable = (file: string) => (cause: unknown) => new CarrierUnavailable({ reason: "Unloadable", path: file, detail: cause instanceof Error ? cause.message : String(cause) });

export const carrierAt = (file: string) =>
  Effect.gen(function* () {
    const found = yield* Effect.try({ try: () => lstatSync(file, { throwIfNoEntry: false }), catch: unloadable(file) });
    if (found === undefined) return yield* new CarrierUnavailable({ reason: "Absent", path: file, detail: "no file exists at the addon path" });
    return yield* Effect.try({ try: () => loadCarrier(file), catch: unloadable(file) });
  });

export const layerAt = (file: string) => Layer.effect(Carrier)(carrierAt(file));

export const layerInstalled = Layer.effect(Carrier)(Effect.suspend(() => carrierAt(installedAddon())));
