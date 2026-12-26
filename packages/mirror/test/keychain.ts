import { chmodSync, copyFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const password = "ownmcp-test";

export const security = async (home: string, ...words: ReadonlyArray<string>) => {
  const child = Bun.spawn(["/usr/bin/security", ...words], { env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, stdout, stderr };
};

const done = async (home: string, ...words: ReadonlyArray<string>) => {
  const { code, stderr } = await security(home, ...words);
  if (code !== 0) throw new Error(`security ${words[0]} ended with ${code}: ${stderr.trim()}`);
};

export const keychainOf = (home: string) => path.join(home, "Library", "Keychains", "ownmcp-test.keychain-db");

export const newDefaultOf = (home: string) => path.join(path.dirname(keychainOf(home)), "ownmcp-other.keychain-db");

export const lock = (home: string, keychain = keychainOf(home)) => done(home, "lock-keychain", keychain);

export const unlock = (home: string, keychain = keychainOf(home)) => done(home, "unlock-keychain", "-p", password, keychain);

export type Damage = "moved" | "unreadable" | "overwritten";

const wholeOf = (home: string) => `${keychainOf(home)}.whole`;

export const damaged = (home: string, damage: Damage) => {
  renameSync(keychainOf(home), wholeOf(home));
  if (damage === "overwritten") writeFileSync(keychainOf(home), "x".repeat(4_096));
  if (damage === "unreadable") {
    copyFileSync(wholeOf(home), keychainOf(home));
    chmodSync(keychainOf(home), 0);
  }
};

export const repaired = (home: string) => renameSync(wholeOf(home), keychainOf(home));

const madeDefault = async (home: string, keychain: string, ...others: ReadonlyArray<string>) => {
  await done(home, "create-keychain", "-p", password, keychain);
  await done(home, "set-keychain-settings", keychain);
  await done(home, "list-keychains", "-d", "user", "-s", keychain, ...others);
  await done(home, "default-keychain", "-d", "user", "-s", keychain);
  await done(home, "unlock-keychain", "-p", password, keychain);
  return () => done(home, "delete-keychain", keychain);
};

export const privateKeychain = async (home: string) => {
  mkdirSync(path.dirname(keychainOf(home)), { recursive: true });
  mkdirSync(path.join(home, "Library", "Preferences"), { recursive: true });
  return madeDefault(home, keychainOf(home));
};

export const newDefaultKeychain = (home: string) => madeDefault(home, newDefaultOf(home), keychainOf(home));
