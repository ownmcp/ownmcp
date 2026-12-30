import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./harness.ts";
import { long } from "./installed-targets.ts";

export const name = "dev.ownmcp.companion";

export const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`;

const googleChrome = path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");

export const ownPlace = path.join(googleChrome, "NativeMessagingHosts");

export const powershell = (command: string) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: long });

const registryValue = async () => (await powershell(`(Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}' -ErrorAction SilentlyContinue).'(default)'`)).stdout.trim();

export const writeRegistryValue = (file: string) => run(["reg.exe", "add", registryKey, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);

const registrationFile = async () => {
  if (process.platform === "win32") return registryValue();
  return process.platform === "darwin" ? path.join(ownPlace, `${name}.json`) : `/etc/opt/chrome/native-messaging-hosts/${name}.json`;
};

export type Registration = { readonly file: string; readonly text: string | undefined };

export const registered = async (): Promise<Registration> => {
  const file = await registrationFile();
  return { file, text: file !== "" && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined };
};
