import fs from "node:fs";
import path from "node:path";
import { installedAddon } from "@ownmcp.dev/mirror/carrier";
import { Schema } from "effect";
import { addonFile } from "../../../../packages/sqlcipher/build.ts";
import { build, engineEntry } from "../../build.ts";
import { privateKeychain } from "../../../../packages/mirror/test/keychain.ts";
import { engineName, type Environment, onFinish, run, scratch } from "../harness.ts";

const Loaded = Schema.Struct({ name: Schema.Literal("carrier"), path: Schema.String, info: Schema.Struct({ cipherVersion: Schema.Literal("4.21.0 community") }) });

export const probed = (env: Environment = {}): Environment => ({
  ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))),
  ...env,
  OWNMCP_PROBE: "1",
});

export const ownCredentials = async (): Promise<Environment> => {
  if (process.platform !== "darwin") return probed();
  const home = scratch("keychain-home");
  onFinish(await privateKeychain(home));
  return probed({ HOME: home });
};

export const loadedAddon = async (engine: string) => {
  const { exitCode, stdout, stderr } = await run([engine, "probe", "carrier"], { env: probed(), timeoutMs: 60_000 });
  const loaded = Schema.decodeUnknownOption(Schema.fromJsonString(Loaded))(stdout.trim());
  if (exitCode !== 0 || loaded._tag === "None" || fs.realpathSync.native(loaded.value.path) !== fs.realpathSync.native(installedAddon(engine))) throw new Error(`The engine loads no addon from ${installedAddon(engine)}: exit ${exitCode}, ${stdout.trim()} ${stderr.trim()}`);
  return `${loaded.value.path} with SQLCipher ${loaded.value.info.cipherVersion}`;
};

export const stagedEngine = async (directory: string) => {
  const engine = await build(engineEntry, path.join(directory, "bin", engineName));
  const addon = installedAddon(engine);
  fs.mkdirSync(path.dirname(addon), { recursive: true });
  fs.copyFileSync(addonFile(), addon);
  return engine;
};
