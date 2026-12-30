import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ActionName, Input, Output } from "@ownmcp.dev/actions/registry";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { FileRow } from "@ownmcp.dev/mirror/fence";
import { Context, Duration, Effect, Exit, Layer, Logger, Result, Scope } from "effect";
import { HeldRetry } from "../src/account-data.ts";
import type { FileStore, SurveyedFiles } from "../src/account-erasers.ts";
import { AccountRegistry } from "../src/accounts.ts";
import { type MirrorPlace, openFence } from "../src/daemon.ts";
import { platformOf } from "../src/engine.ts";
import { FilesHeld } from "../src/files/store.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { FenceStore } from "../src/platform.ts";
import { ShellControl } from "../src/supervised.ts";
import { type Client, connected } from "./actions-client.ts";
import { servicesAt } from "./mirror-start.ts";
import { own } from "./own-installation.ts";
import { type FixtureOptions, platformAt, scriptedLease } from "./platform-engine.ts";
import { enrolmentWith } from "./registered-accounts.ts";
import { absentShell } from "./stand-in-registry.ts";

const ofTheSystem: ReadonlySet<string> = new Set([".parts", ".DS_Store", "Thumbs.db", "desktop.ini"]);

export type StoreSeams = {
  readonly before?: (step: "erase" | "abandon", account: string) => Effect.Effect<void>;
  readonly isStuck?: (name: string) => boolean;
};

const statOf = (file: string) => lstatSync(file, { throwIfNoEntry: false });

const standInStore =
  ({ before = () => Effect.void, isStuck = () => false }: StoreSeams): NonNullable<MirrorPlace["fileStore"]> =>
  (files, media, fence) => {
    const folderOf = (account: string) => path.join(media, account);
    const rowsOf = (account: string) => Effect.map(Effect.orDie(fence.files), (rows) => rows.filter((row) => row.account === account));
    const totalOf = (rows: ReadonlyArray<FileRow>) => ({ files: rows.filter(({ committed }) => committed > 0).length, bytes: rows.reduce((bytes, { committed }) => bytes + committed, 0) });
    const stateOf = (account: string): SurveyedFiles["state"] => {
      const stats = statOf(folderOf(account));
      if (stats === undefined) return "gone";
      return stats.isDirectory() ? "there" : "refused";
    };
    const othersIn = (account: string, rows: ReadonlyArray<FileRow>): SurveyedFiles["others"] => {
      const state = stateOf(account);
      if (state === "gone") return rows.length === 0 && (statOf(media) === undefined || existsSync(media)) ? "none" : "unknown";
      if (state === "refused") return "unknown";
      return readdirSync(folderOf(account)).some((name) => !ofTheSystem.has(name) && !rows.some((row) => row.path === name)) ? "some" : "none";
    };
    const goneFrom = (account: string) => Effect.flatMap(rowsOf(account), (rows) => Effect.forEach(rows, ({ id }) => Effect.orDie(fence.fileGone(id)), { discard: true }));
    return {
      survey: (account) => Effect.map(rowsOf(account), (rows) => ({ folder: folderOf(account), state: stateOf(account), ...totalOf(rows), others: othersIn(account, rows) })),
      erase: (account) =>
        Effect.gen(function* () {
          yield* before("erase", account);
          const rows = yield* rowsOf(account);
          const held = (open: FilesHeld["open"]) => new FilesHeld({ cause: "fileError", open, ...totalOf(rows) });
          if (stateOf(account) !== "there") return yield* held({ _tag: "Folder", folder: folderOf(account) });
          const names = readdirSync(folderOf(account));
          for (const name of names) if (!isStuck(name)) rmSync(path.join(folderOf(account), name), { recursive: true });
          const first = names.find(isStuck);
          if (first !== undefined) return yield* held({ _tag: "Files", first });
          yield* goneFrom(account);
          return names.length;
        }),
      abandon: (account) =>
        Effect.gen(function* () {
          yield* before("abandon", account);
          const rows = yield* rowsOf(account);
          yield* goneFrom(account);
          return { ...totalOf(rows), folder: folderOf(account) };
        }),
      tidy: (account) =>
        Effect.sync(() => {
          for (const folder of [path.join(folderOf(account), ".parts"), folderOf(account)]) if (statOf(folder)?.isDirectory() === true && readdirSync(folder).length === 0) rmdirSync(folder);
        }),
    };
  };

export const folderIn = (root: string, account: string) => path.join(mirrorLayout(root).media, account);

export const placeIn = (root: string, account: string, files: { readonly [name: string]: string }) => {
  mkdirSync(path.join(folderIn(root, account), ".parts"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folderIn(root, account), name)), { recursive: true });
    writeFileSync(path.join(folderIn(root, account), name), text);
  }
};

export const contentIn = (folder: string): { readonly [name: string]: string } =>
  Object.fromEntries(
    (existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: "utf8" }) : [])
      .toSorted()
      .flatMap((name) => (statSync(path.join(folder, name)).isFile() ? [[name, readFileSync(path.join(folder, name), "utf8")] as const] : [])),
  );

const idOf = (account: string, name: string) => BigInt(`0x${createHash("sha256").update(`${account}/${name}`).digest("hex")}`).toString(36).slice(0, 20);

export const saveIn = async (root: string, account: string, files: { readonly [name: string]: string }) => {
  placeIn(root, account, files);
  const rows = Object.entries(files).map(([name, text]): FileRow => {
    const { ino, mtimeNs } = statSync(path.join(folderIn(root, account), name), { bigint: true });
    const size = Buffer.byteLength(text);
    const sha256 = createHash("sha256").update(text).digest("hex");
    return { id: idOf(account, name), account, generation: "g1", source: { _tag: "Entity", entity: "file", key: name }, version: "v1", class: "retained", type: "text/plain", size, committed: size, sha256, state: "ready", path: name, inode: String(ino), modified: String(mtimeNs), progressed: Date.now() };
  });
  await Effect.runPromise(Effect.scoped(Effect.flatMap(openFence(root, "retained"), (fence) => Effect.forEach(rows, fence.fileAdded, { discard: true }))).pipe(Effect.provide(servicesAt(root))));
};

export type WorldOptions = { readonly store?: StoreSeams; readonly fixture?: FixtureOptions; readonly retry?: Duration.Duration; readonly opens?: Effect.Effect<Output<"account open-folder">, CatalogError> };

const closers: Array<() => Promise<unknown>> = [];

export const closeWorlds = async () => {
  for (const close of closers.splice(0).reverse()) await close();
};

export const worldAt = async (root: string, { store = {}, fixture = {}, retry = Duration.seconds(30), opens = Effect.succeed({ result: "opened" }) }: WorldOptions = {}) => {
  const asked: Array<string> = [];
  const logs: Array<string> = [];
  const shell: ShellControl = { ...absentShell, present: true, openFolder: (folder) => Effect.suspend(() => (asked.push(folder), opens)) };
  const { lease } = scriptedLease(() => Effect.die(new Error("No account of this test calls its site.")));
  const references = Layer.mergeAll(Logger.layer([Logger.make(({ message, cause }) => void logs.push(`${String(message)} ${String(cause)}`))]), Layer.succeed(HeldRetry)(retry), Layer.succeed(ShellControl)(shell));
  const layer = platformOf({ ...platformAt(root, fixture).place, fileStore: standInStore(store) }, own, enrolmentWith(lease)).pipe(Layer.provideMerge(references));
  const scope = Scope.makeUnsafe();
  const context = await Effect.runPromise(Scope.provide(Layer.build(layer), scope));
  let closing: Promise<unknown> | undefined;
  const close = () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void)));
  closers.push(close);
  const call = <Name extends ActionName>(name: Name, input: Input<Name>): Promise<unknown> =>
    Effect.runPromise(
      Effect.scoped(Effect.flatMap(connected, (client: Client) => Effect.result<unknown, CatalogError, never>(Reflect.apply(client[name], client, [input])))).pipe(
        Effect.provideContext(context),
        Effect.map(Result.match({ onSuccess: (value) => value, onFailure: (error) => ("paths" in error ? [error._tag, error.paths] : error._tag) })),
      ),
    );
  const inFence = <A>(work: Parameters<typeof FenceStore.Service.use<A>>[0]) => Effect.runPromise(Context.get(context, FenceStore).use(work));
  return {
    call,
    asked,
    logs,
    close,
    pending: () => inFence((fence) => Effect.map(fence.pending, (rows) => rows.flatMap(({ selection }) => selection))),
    records: () => inFence((fence) => Effect.map(fence.files, (rows) => rows.map((row) => row.account))),
    stateOf: async (account: string) => (await Effect.runPromise(Context.get(context, AccountRegistry).known)).find((row) => row.account === account)?.held?._tag,
  };
};

export type World = Awaited<ReturnType<typeof worldAt>>;
