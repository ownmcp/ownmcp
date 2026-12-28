import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const repository = "ownmcp-integrations/registry";
const places = [
  { name: "recipes", secret: "REGISTRY_RECIPES_KEY", environments: ["registry-publish"] },
  { name: "freshness", secret: "REGISTRY_FRESHNESS_KEY", environments: ["registry-publish", "registry-refresh"] },
] as const;

export const makeOnlineKeys = async (folder: string, gh: string) => {
  for (const { name, secret, environments } of places) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    for (const environment of environments) {
      const { exitCode } = Bun.spawnSync([gh, "secret", "set", secret, "--env", environment, "--repo", repository], { stdin: Buffer.from(pem), stdout: "ignore", stderr: "inherit" });
      if (exitCode !== 0) throw new Error(`GitHub did not take ${secret} for ${environment}. Start again with a fresh folder, which makes new keys.`);
    }
    await writeFile(path.join(folder, `${name}.pem`), publicKey.export({ format: "pem", type: "spki" }));
  }
};
