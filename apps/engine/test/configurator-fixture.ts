import fs from "node:fs";
import path from "node:path";
import { type LocalClient, localClients, type Place, type System } from "@ownmcp.dev/actions/clients";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Result, Schedule } from "effect";
import { type Configurator, makeConfigurator, type Point, type Settings } from "../src/clients/configurator.ts";
import { bundleIn, extensionId } from "../src/clients/bundle.ts";
import { installationIn } from "../src/clients/installation.ts";
import { copiesOf, journalIn, osUserOf } from "../src/clients/layer.ts";
import { openJournal, undoWantedIn } from "../src/clients/journal.ts";
import { destinationOf, resolve, type Surroundings } from "../src/clients/places.ts";
import { writerIn } from "../src/clients/programs.ts";
import type { Reach } from "../src/clients/reach.ts";
import { system } from "../src/system.ts";
import { scratch } from "./harness.ts";
import { placeProgram } from "./stand-in-program.ts";

export type Variables = { readonly CODEX_HOME?: string; readonly GROK_HOME?: string; readonly CLAUDE_CONFIG_DIR?: string };

export type Root = { readonly root: string; readonly moved: Variables; readonly data: string; readonly surroundings: Surroundings; readonly command: string };

const made = (directory: string) => {
  fs.mkdirSync(directory, { recursive: true });
  return directory;
};

export const privateOnWindows = (directory: string) => {
  if (process.platform !== "win32") return;
  const user = process.env["USERNAME"] ?? "";
  const result = Bun.spawnSync(["icacls", directory, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", "SYSTEM:(OI)(CI)F", "/grant:r", "Administrators:(OI)(CI)F"]);
  if (result.exitCode !== 0) throw new Error(`icacls failed: ${result.stderr.toString()}`);
};

export const rootAt = (root: string, moved: Variables): Root => {
  const roots = {
    home: made(path.join(root, "home")),
    localAppData: made(path.join(root, "local")),
    appData: made(path.join(root, "roaming")),
    programFiles: made(path.join(root, "program files")),
    ...(system === "win32" ? {} : { root: made(path.join(root, "root")) }),
  };
  for (const directory of Object.values(moved)) made(directory);
  const command = path.join(made(path.join(root, "Own MCP", "bin")), system === "win32" ? "ownmcp-stdio.exe" : "ownmcp-stdio");
  return { root, moved, data: made(path.join(root, "data")), surroundings: { roots, loginPath: [], variables: moved }, command };
};

export const rootIn = (label: string, variables: (root: string) => Variables = () => ({})) => {
  const root = scratch(label);
  privateOnWindows(root);
  return rootAt(root, variables(root));
};

export const destinationIn = (where: Root, client: LocalClient, on = system) => {
  const destination = destinationOf(client, on, where.surroundings);
  if (destination === undefined) throw new Error(`No destination for ${client.id}.`);
  return destination;
};

export const definition = (id: LocalClient["id"]) => {
  const found = localClients.find((client) => client.id === id);
  if (found === undefined) throw new Error(`No program ${id}.`);
  return found;
};

export const claudeOn: System = system === "win32" ? "win32" : "darwin";

const claudeApp: LocalClient = definition("claude-desktop");

export const extensionPlacesOn = (on: System): ReadonlyArray<Place> => claudeApp.systems[on].extensions ?? [];

export const readOnlySettingsIn = (where: Root) => claudeApp.systems.win32.readOnly?.flatMap((place) => resolve("win32", where.surroundings, place) ?? []) ?? [];

export const installExtension = (where: Root, manifest: string, index = 0, on = claudeOn) => {
  const file = path.join(resolve(on, where.surroundings, extensionPlacesOn(on)[index] ?? ["home"]) ?? "", extensionId, "manifest.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, manifest);
  return file;
};

export const prepareDirectory = (where: Root, client: LocalClient, on = system) => made(path.dirname(destinationIn(where, client, on)));

const programsOnWindows: { readonly [id in VendorClient]?: ReadonlyArray<string> } = { "codex-cli": ["local", "Programs", "OpenAI", "Codex", "bin"], "antigravity-cli": ["local", "agy", "bin"] };

const programsIn = (where: Root, id: VendorClient) => path.join(where.root, ...((system === "win32" ? programsOnWindows[id] : undefined) ?? ["home", ".local", "bin"]));

const vendorPrograms = { "claude-code": { program: "claude", build: "2.1.358" }, "codex-cli": { program: "codex", build: "0.180.0" }, "antigravity-cli": { program: "agy", build: "1.6.7" } } as const;

export type VendorClient = keyof typeof vendorPrograms;

export const vendorCalls = (where: Root) => path.join(where.root, "calls");

export const installVendor = (where: Root, id: VendorClient, { fault = "none", build = vendorPrograms[id].build, folder = programsIn(where, id) }: { readonly fault?: string; readonly build?: string; readonly folder?: string } = {}) => {
  const { program } = vendorPrograms[id];
  const order = JSON.stringify({ program, build, fault, calls: vendorCalls(where) });
  placeProgram(folder, program, [process.execPath, path.join(import.meta.dir, "vendor-program.ts"), order]);
};

export type Options = { readonly qualified?: boolean; readonly unsupported?: Settings["unsupported"]; readonly qualifies?: Settings["qualifies"]; readonly reached?: (point: Point) => Effect.Effect<void>; readonly contents?: Settings["contents"]; readonly on?: System; readonly answers?: Settings["answers"]; readonly vendorWait?: number; readonly formerWait?: number; readonly retryAfter?: number; readonly reach?: Reach };

export const environmentOf = ({ surroundings: { roots, loginPath, variables } }: Root) => {
  const { CODEX_HOME: _, CLAUDE_CONFIG_DIR: __, ...inherited } = process.env;
  return { ...inherited, HOME: roots.home, USERPROFILE: roots.home, PATH: [...loginPath, process.env["PATH"]].join(path.delimiter), ...variables };
};

export const alwaysAnswers: Reach = { ready: Effect.void, answers: () => Effect.succeed(true), whenAnswers: () => Effect.void, askAgain: Effect.void };

export const configuratorIn = (where: Root, options: Options = {}) =>
  Effect.gen(function* () {
    const installation = yield* installationIn(where.data);
    const osUser = osUserOf(system);
    const journal = yield* openJournal(journalIn(where.data), osUser);
    const lifetime = yield* Effect.scope;
    const reach = options.reach ?? alwaysAnswers;
    return makeConfigurator({
      journal,
      system: options.on ?? system,
      surroundings: where.surroundings,
      osUser,
      installation,
      command: where.command,
      unsupported: options.unsupported ?? (() => Effect.succeed(undefined)),
      qualifies: options.qualifies ?? (() => Effect.succeed(options.qualified ?? true)),
      write: writerIn((client) => copiesOf(options.on ?? system, where.surroundings, client, reach), environmentOf(where), reach),
      answers: options.answers ?? (() => Effect.succeed(true)),
      bundle: bundleIn(where.data),
      reach,
      later: (work) => Effect.asVoid(Effect.forkIn(work, lifetime)),
      ...(options.vendorWait === undefined ? {} : { vendorWait: options.vendorWait }),
      ...(options.formerWait === undefined ? {} : { formerWait: options.formerWait }),
      ...(options.retryAfter === undefined ? {} : { retryAfter: options.retryAfter }),
      ...(options.reached === undefined ? {} : { reached: options.reached }),
      ...(options.contents === undefined ? {} : { contents: options.contents }),
    });
  });

export const using = <A>(where: Root, use: (configurator: Configurator) => Effect.Effect<A, CatalogError>, options: Options = {}) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(configuratorIn(where, options), (configurator) => Effect.result(use(configurator)))));

export type Outcome = { readonly ok: unknown } | { readonly error: CatalogError };

export const outcomeOf = <A>(result: Result.Result<A, CatalogError>): Outcome => (Result.isSuccess(result) ? { ok: result.success } : { error: result.failure });

export const connectIn = async (where: Root, id: LocalClient["id"], options: Options = {}) => outcomeOf(await using(where, (configurator) => configurator.connect({ client: definition(id), profile: "default" }), options));

export const undoIn = async (where: Root, id: LocalClient["id"], options: Options = {}) => outcomeOf(await using(where, (configurator) => configurator.undo({ client: definition(id) }), options));

const waitingUndos = (where: Root) => Effect.scoped(Effect.flatMap(openJournal(journalIn(where.data), osUserOf(system)), ({ open }) => Effect.map(open, (operations) => operations.filter(({ outcome }) => undoWantedIn(outcome) !== undefined))));

export const reconcileIn = (where: Root, options: Options = {}) =>
  using(where, ({ reconcile }) => Effect.andThen(reconcile, waitingUndos(where).pipe(Effect.repeat({ until: (undos) => undos.length === 0, schedule: Schedule.spaced("10 millis") }), Effect.timeoutOption("10 seconds"), Effect.asVoid)), options);

export const installationOf = (where: Root) => Effect.runSync(installationIn(where.data));

export const bytesOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);
