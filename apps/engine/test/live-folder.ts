import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { credentialId, type CredentialRef, type Credentials } from "@ownmcp.dev/mirror/credential";
import { Effect, Schema } from "effect";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { currentUserSid } from "../src/windows/pipe.ts";
import { filledStoresIn, foldersIn } from "./saved-accounts.ts";

export class Refused extends Error {}

const Note = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^live-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)),
    signedInAt: Schema.optionalKey(Schema.String),
    keys: Schema.Array(Schema.Struct({ purpose: Schema.Literals(["mirror", "journal", "capture", "issuer"]), account: Schema.String, generation: Schema.String })),
  }),
);

type Note = typeof Note.Type;

const noteIn = (folder: string) => path.join(folder, "live-reads.json");

const readNote = (folder: string) => Schema.decodeUnknownSync(Note)(readFileSync(noteIn(folder), "utf8"));

const writeNote = (folder: string, note: Note) => writeFileSync(noteIn(folder), Schema.encodeSync(Note)(note), { mode: 0o600 });

const resolved = (given: string): string => {
  const at = path.resolve(given);
  if (existsSync(at)) return realpathSync(at);
  const parent = path.dirname(at);
  return parent === at ? at : path.join(resolved(parent), path.basename(at));
};

const holds = (outer: string, inner: string) => {
  const way = path.relative(outer, inner);
  return way === "" || (way.split(path.sep)[0] !== ".." && !path.isAbsolute(way));
};

const above = (folder: string): ReadonlyArray<string> => {
  const parent = path.dirname(folder);
  return parent === folder ? [folder] : [folder, ...above(parent)];
};

const withoutInheritedRights = (folder: string): ReadonlyArray<string> | undefined => {
  if (process.platform === "win32") return ["icacls", folder, "/inheritance:r", "/grant:r", `*${currentUserSid()}:(OI)(CI)F`];
  return process.platform === "darwin" ? ["chmod", "-N", folder] : undefined;
};

const closedToOthers = (folder: string) => {
  const command = withoutInheritedRights(folder);
  if (command !== undefined && Bun.spawnSync([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return false;
  const { uid, mode } = statSync(folder);
  return process.platform === "win32" || (uid === process.getuid?.() && (mode & 0o077) === 0);
};

export const openFolder = (given: string, app: string) => {
  const folder = resolved(given);
  const installed = resolved(app);
  if (holds(installed, folder) || holds(folder, installed)) throw new Refused("The folder belongs to the installed OwnMCP. Name another one.");
  if (above(folder).some((directory) => existsSync(path.join(directory, ".git")))) throw new Refused("The folder lies in a Git repository. Name one outside.");
  const known = existsSync(noteIn(folder));
  if (existsSync(folder) && !known) throw new Refused("The folder is already there, and this program did not make it. Name a new one.");
  if (!known) mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!closedToOthers(folder)) throw new Refused("Other users can open the folder. Name a new one.");
  if (!known) writeNote(folder, { id: `live-${crypto.randomUUID()}`, keys: [] });
  return folder;
};

export const signedInAt = (folder: string) => readNote(folder).signedInAt;

export const noteSignIn = (folder: string) => writeNote(folder, { ...readNote(folder), signedInAt: new Date().toISOString() });

const nameOf = ({ id }: Note) => `${id}.`;

const ownRef = (folder: string, ref: CredentialRef): CredentialRef => ({ ...ref, account: `${nameOf(readNote(folder))}${ref.account}` });

export const keysToRemove = (folder: string) => {
  const note = readNote(folder);
  const foreign = note.keys.filter(({ account }) => !account.startsWith(nameOf(note)));
  if (foreign.length > 0) throw new Refused(`The folder names keys that are not its own: ${foreign.map(credentialId).join(", ")}. Nothing was deleted.`);
  return note.keys;
};

export const ownKeys = (folder: string, keyring: Credentials["Service"]): Credentials["Service"] => ({
  keyring: keyring.keyring,
  lookup: (ref) => keyring.lookup(ownRef(folder, ref)),
  create: (ref, key) =>
    Effect.suspend(() => {
      const own = ownRef(folder, ref);
      const note = readNote(folder);
      if (!note.keys.some((held) => credentialId(held) === credentialId(own))) writeNote(folder, { ...note, keys: [...note.keys, own] });
      return keyring.create(own, key);
    }),
  remove: (ref) => keyring.remove(ownRef(folder, ref)),
});

const keysLeft = async (keys: ReadonlyArray<CredentialRef>, keyring: Credentials["Service"]) => {
  const looked = await Effect.runPromise(Effect.forEach(keys, (ref) => Effect.map(keyring.lookup(ref), ({ _tag }) => ({ ref, _tag }))));
  return looked.flatMap(({ ref, _tag }) => (_tag === "Missing" ? [] : [`the key ${credentialId(ref)}`]));
};

export const partsIn = (folder: string) => [...foldersIn(folder).map((name) => `the browser folder ${name}`), ...filledStoresIn(folder).map((name) => `the store ${name}`)];

const nothingLeft = (left: ReadonlyArray<string>) => {
  if (left.length > 0) throw new Refused(`These parts are still there: ${left.join(", ")}.`);
};

export const removeFolder = async (folder: string, keyring: Credentials["Service"]) => {
  const keys = keysToRemove(folder);
  nothingLeft([...partsIn(folder), ...(await keysLeft(keys.filter(({ purpose }) => purpose === "mirror"), keyring))]);
  await Effect.runPromise(Effect.forEach(keys, (ref) => keyring.remove(ref)));
  nothingLeft(await keysLeft(keys, keyring));
  await removeOnceReleased(folder);
  nothingLeft(existsSync(folder) ? [`the folder ${folder}`] : []);
};
