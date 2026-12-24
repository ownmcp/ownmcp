import fs from "node:fs";
import path from "node:path";
import { type Environment, run, until } from "./harness.ts";
import type { KeyLock } from "./installed-deletion.ts";
import { shown } from "./installed-targets.ts";

export const unlockedKeyring = async (env: Environment, home: string, ...flags: ReadonlyArray<string>) => {
  fs.mkdirSync(home, { recursive: true });
  const daemon = Bun.spawn(["gnome-keyring-daemon", "--unlock", "--components=secrets", ...flags], { env: { ...env, HOME: home, XDG_DATA_HOME: path.join(home, "share") }, stdin: new TextEncoder().encode("ownmcp-ci"), stdout: "ignore", stderr: "ignore" });
  await daemon.exited;
  await until(
    async () => (await run(["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner", "org.freedesktop.secrets"], { env })).stdout.includes("true"),
    10_000,
    "The unlocked keyring on the session bus",
  );
};

const loginCollection = "/org/freedesktop/secrets/collection/login";

export const keyringLock = (env: Environment, home: string): KeyLock => {
  const asked = async (object: string, method: string, ...words: ReadonlyArray<string>) => {
    const ran = await run(["gdbus", "call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", object, "--method", method, ...words], { env });
    if (ran.exitCode !== 0) throw new Error(`${method}: ${shown(ran)}`);
    return ran.stdout;
  };
  const locked = async () => (await asked(loginCollection, "org.freedesktop.DBus.Properties.Get", "org.freedesktop.Secret.Collection", "Locked")).includes("true");
  return {
    lock: async () => {
      await asked("/org/freedesktop/secrets", "org.freedesktop.Secret.Service.Lock", `['${loginCollection}']`);
      await until(locked, 10_000, "The lock of the keyring");
    },
    unlock: async () => {
      await unlockedKeyring(env, home, "--replace");
      await until(async () => !(await locked()), 10_000, "The unlock of the keyring");
    },
  };
};
