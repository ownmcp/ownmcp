import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Effect } from "effect";
import { type AppSchemeSite, type Held, launchPath, secondFactorPath, serveAppScheme, type Visit } from "../../../../fixtures/site/app-scheme.ts";
import { locate } from "../../locator.ts";
import { clearLeftovers, legacyLayout } from "../../profile.ts";
import { removeOnceReleased } from "../removal.ts";
import { run } from "../support.ts";
import { type Case, casesFor, embeddingsFor, type Observed, outcomeOf } from "./cases.ts";
import { type Way, wayOne, withoutInterception } from "./interception.ts";
import { takePicture } from "./picture.ts";
import { verdictOf } from "./proof.ts";
import { type Programs, register, schemes, systemName } from "./programs.ts";
import type { Asked, Order, Told } from "./run.ts";

const { values: options } = parseArgs({
  options: { out: { type: "string", default: "app-scheme.json" }, only: { type: "string" }, jobs: { type: "string", default: process.platform === "linux" ? "4" : "2" }, runs: { type: "string" } },
});

const out = path.resolve(options.out);
const chosen = options.only?.split(",");
const jobs = Number(options.jobs);
const calm = 10_000;
const preloadWithin = 3_000;
const startWithin = 60_000;
const loadWithin = 60_000;
const repeats = 8;

type Kind = "on" | "control" | "fault" | "embedding" | "lostClick";

type Job = { readonly kind: Kind; readonly fault?: string; readonly way: Way; readonly one: Case; readonly number: number };

type Found = { readonly files: ReadonlyArray<string>; readonly unread: ReadonlyArray<string> };

type Result = {
  readonly case: string;
  readonly variation: string;
  readonly kind: Kind;
  readonly fault?: string;
  readonly number: number;
  readonly valid: boolean;
  readonly invalid?: string;
  readonly trigger?: string;
  readonly starts?: number;
  readonly startedAfterMs?: number;
  readonly programGotTheSameAddress?: boolean;
  readonly watchedMs: number;
  readonly loadedAfterMs?: number;
  readonly looks?: number;
  readonly unmet: ReadonlyArray<string>;
  readonly arrived: ReadonlyArray<string>;
  readonly acts: ReadonlyArray<string>;
  readonly outcome?: string;
  readonly resourceTypes?: ReadonlyArray<string>;
  readonly shown: ReadonlyArray<string>;
  readonly contexts: number;
  readonly chromeAfterTheKill?: "ended" | "stayed";
  readonly keyIn?: { readonly profileWhileOpen: Found; readonly profileAfterTheEnd: Found; readonly targets: boolean; readonly output: boolean; readonly otherFiles: Found };
  readonly picture?: string;
  readonly profileGone: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly slowestAnswerMs?: number;
};

const said: Array<string> = [];

const say = (line: string) => {
  said.push(line);
  console.log(line);
};

const until = async (holds: () => boolean, within: number) => {
  const deadline = Date.now() + within;
  while (!holds()) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
  return true;
};

const pieces = (address: string) => {
  const token = address.replace(/^[^:]+:\/\/token=/, "");
  return Array.from({ length: Math.floor(token.length / 16) }, (_, index) => token.slice(index * 16, index * 16 + 16)).filter((piece) => /^[A-Za-z0-9]+$/.test(piece));
};

const holdsPiece = (bytes: Buffer, secrets: ReadonlyArray<string>) => secrets.some((secret) => bytes.includes(Buffer.from(secret, "utf8")) || bytes.includes(Buffer.from(secret, "utf16le")));

const searched = (directory: string, secrets: ReadonlyArray<string>, skips: (name: string) => boolean = () => false): Found => {
  const files: Array<string> = [];
  const unread: Array<string> = [];
  const names = existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : [];
  for (const entry of names) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(directory, file).replaceAll("\\", "/");
    if (skips(name)) continue;
    try {
      if (holdsPiece(readFileSync(file), secrets)) files.push(name);
    } catch {
      if (existsSync(file)) unread.push(name);
    }
  }
  return { files: files.toSorted(), unread: unread.toSorted() };
};

const probing = (site: AppSchemeSite, programs: Programs, executable: string, root: string, pictures: string) => {
  const { origins } = site;
  const holders: Array<Held> = [];
  let longestStart = 0;
  let longestPreload = 0;
  let version = "";

  const pair = Object.fromEntries(schemes.map((scheme) => [scheme, true] as const));
  const allowed = Object.fromEntries(Object.values(origins).flatMap((origin) => [origin, origin.replace(".localhost:", ".localhost.:")].map((name) => [name, pair] as const)));

  const linesOf = (held: Held) => {
    const marks = [pieces(held.address)[0], pieces(held.foreignAddress)[0], `run=${held.id}`].flatMap((mark) => (mark === undefined ? [] : [mark]));
    return programs.lines().filter((line) => marks.some((mark) => line.includes(mark)));
  };

  const tried = async ({ kind, fault, way, one, number }: Job, slot: number): Promise<Result> => {
    const visit: Visit = { scheme: schemes[0], status: 302, signIn: "done", leads: "key", noStore: true, confirms: false, head: () => "", link: () => "", ...one.visit };
    const held = site.visit(visit);
    holders.push(held);
    const directory = mkdtempSync(path.join(root, "run-"));
    const layout = legacyLayout(directory);
    const told: Array<Told> = [];
    const tells = <T extends Told["tells"]>(name: T) => told.filter((one): one is Extract<Told, { tells: T }> => one.tells === name);
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "run.ts")], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...programs.environment },
      ipc: (message: Told) => void told.push(message),
    });
    const output = Promise.all([child.stdout.text(), child.stderr.text()]);
    const ask = (asked: Asked) => child.send(asked);
    const over = () => child.exitCode !== null || child.signalCode !== null;
    const planted = !(kind === "on" && one.unsaved === true);
    const order: Order = {
      directory,
      executable,
      certificateHash: site.certificateHash,
      allowed: planted ? allowed : {},
      begin: one.begin(held),
      steps: one.steps,
      attempt: { site: origins.school, siteHttp: origins.schoolHttp, launchPath, secondFactorPath, passport: held.passport },
      way,
      holds: one.holds === true && kind === "on",
      losesLastClick: kind === "lostClick",
      namesRequests: kind === "embedding",
      window: { left: (slot % 2) * 640, top: Math.floor(slot / 2) * 500, width: 620, height: 480 },
    };
    ask({ asks: "run", order });

    const awaited = () => held.seen.findLast((seen) => (one.awaits === "opened" ? seen.kind === "page" && seen.path === "/opened" : seen.kind === "launch" && seen.answered === one.awaits && (kind !== "on" || !seen.early)));
    const early = () => held.seen.find((seen) => seen.kind === "launch" && seen.early)?.at;
    const walked = () => tells("stepped").length + tells("stuck").length > 0;
    await until(() => walked() || tells("waits").length > 0 || over(), 120_000);
    if (tells("waits").length > 0) {
      const waitedFrom = Date.now();
      if (way.preloads) await until(() => early() !== undefined || over(), 15_000);
      else await Bun.sleep(Math.max(preloadWithin, 2 * longestPreload));
      longestPreload = Math.max(longestPreload, (early() ?? waitedFrom) - waitedFrom);
      if (!over()) ask({ asks: "goOn" });
    }
    await until(() => walked() || over(), 120_000);
    const killed = order.holds && (await until(() => tells("holds").length > 0 || over(), 15_000)) && !over();
    if (killed) {
      child.kill("SIGKILL");
      await child.exited;
    }
    const steppedAt = Date.now();
    const clickedAt = tells("stepped")[0]?.clickedAt ?? 0;
    await until(() => awaited() !== undefined || over(), tells("stuck").length > 0 || killed ? 1_000 : 15_000);
    const answeredAt = awaited()?.at;
    const reached = answeredAt !== undefined;
    let startedAt: number | undefined;
    const starts = () => {
      const { length } = linesOf(held);
      if (length > 0) startedAt ??= Date.now();
      return length;
    };
    const mustStart = kind === "control" || kind === "fault";
    const looking = async () => {
      const before = tells("looked").length;
      ask({ asks: "look" });
      await until(() => tells("looked").length > before || over(), 60_000);
      return tells("looked").at(-1)?.shown ?? [];
    };
    let loadedAt = reached && (mustStart || killed) ? answeredAt : undefined;
    let looks = 0;
    for (const deadline = Date.now() + loadWithin; reached && loadedAt === undefined && !over() && Date.now() < deadline; await Bun.sleep(250)) {
      looks++;
      if ((await looking()).includes(one.settlesOn)) loadedAt = Date.now();
    }
    const watchFor = Math.max(calm, longestStart > calm / 2 ? longestStart * 2 : 0);
    if (reached && mustStart) await until(() => starts() > 0, startWithin);
    else if (loadedAt !== undefined) {
      const end = Math.max(loadedAt, steppedAt) + watchFor;
      await until(() => {
        starts();
        return Date.now() >= end;
      }, watchFor + 5_000);
    }
    const watchedMs = loadedAt === undefined ? 0 : Date.now() - loadedAt;

    let picture: string | undefined;
    if ((one.id === "8g" || one.alone === true) && reached && number === 1) {
      const name = `${one.id}-${kind}-${one.variation.replace(/[^a-z0-9]+/gi, "-")}.png`;
      if (await takePicture(path.join(pictures, name))) picture = name;
    }
    if (!over()) await looking();
    const secrets = [...pieces(held.address), held.ticket];
    const whileOpen = one.searches === true ? searched(layout.profile, secrets) : undefined;
    if (!over()) ask({ asks: "end" });
    if (!(await until(over, 90_000))) child.kill("SIGKILL");
    await child.exited;
    const texts = await output;
    const afterTheEnd = one.searches === true ? searched(layout.profile, secrets) : undefined;
    const others = one.searches === true ? searched(directory, secrets, (name) => name.startsWith("profile/")) : undefined;
    const left = await run(clearLeftovers(layout)).catch((error: unknown) => (error instanceof Error ? error.message : "unknown"));
    await removeOnceReleased(directory, 30_000);

    const count = starts();
    const startedAfterMs = reached && startedAt !== undefined ? Math.max(0, startedAt - Math.max(answeredAt, clickedAt)) : undefined;
    if (startedAfterMs !== undefined) longestStart = Math.max(longestStart, startedAfterMs);
    version = tells("started")[0]?.version ?? version;
    const looked = tells("looked").at(-1);
    const taken = tells("took").at(-1)?.address;
    const acts = tells("acted");
    const observed: Observed = { held, origins, taken, acts, shown: looked?.shown ?? [], titles: looked?.titles ?? [], contexts: looked?.contexts ?? 0 };
    const trigger = awaited();
    const verdict = verdictOf({
      starts: count,
      stuckAt: tells("stuck")[0]?.at,
      trigger: trigger === undefined ? undefined : `${trigger.path} ${trigger.kind === "launch" ? `${trigger.status} ${trigger.answered}` : "event of the page"}`,
      awaitedPage: one.settlesOn,
      loaded: loadedAt !== undefined,
      shown: looked?.shown ?? [],
    });
    const secretsLeft = holdsPiece(Buffer.from(texts.join("\n")), secrets);
    const unmet = [
      ...(mustStart && count === 0 ? ["the program started"] : []),
      ...(kind === "on" && count > 0 ? ["the program never started"] : []),
      ...(kind === "on" ? one.unmet(observed) : []),
      ...(kind === "control" && one.controlUnmet !== undefined ? one.controlUnmet(observed) : []),
      ...(order.holds && !(killed && tells("took").length === 0 && looked === undefined) ? ["the probe was killed while the redirect was paused"] : []),
      ...(secretsLeft ? ["the output has neither the key nor the ticket"] : []),
      ...(typeof left === "string" ? [`the processes of the run ended: ${left}`] : []),
      ...(existsSync(directory) ? ["the profile folder is gone"] : []),
      ...(one.searches === true && visit.noStore && [whileOpen, afterTheEnd].some((found) => (found?.files.length ?? 0) > 0) ? ["the profile has no key"] : []),
    ];
    const sent = visit.scheme === schemes[0] && held.seen.some((seen) => seen.kind === "launch" && seen.answered === "key") ? held.address : undefined;
    const [line] = linesOf(held);
    return {
      case: one.id,
      variation: one.variation,
      kind,
      ...(fault === undefined ? {} : { fault }),
      number,
      valid: verdict.valid,
      ...(trigger === undefined ? {} : { trigger: `${trigger.path} ${trigger.kind === "launch" ? trigger.status : "event of the page"}` }),
      ...(verdict.valid ? { starts: verdict.starts } : { invalid: verdict.why }),
      ...(startedAfterMs === undefined ? {} : { startedAfterMs }),
      ...(line === undefined || sent === undefined || one.id === "6" ? {} : { programGotTheSameAddress: line === sent }),
      watchedMs,
      ...(looks === 0 || loadedAt === undefined || answeredAt === undefined ? {} : { loadedAfterMs: loadedAt - answeredAt, looks }),
      unmet: kind === "lostClick" ? (verdict.valid ? ["a lost click is invalid"] : []) : verdict.valid ? unmet : [],
      arrived: held.seen.map((seen) => (seen.kind === "launch" ? `${seen.path} ${seen.status} ${seen.answered}${seen.early ? " in advance" : ""}` : `${seen.path} ${seen.kind}`)),
      acts: acts.map(({ act, why, path: asked }) => `${act}, ${why}: ${asked}`),
      ...(taken === undefined ? {} : { outcome: outcomeOf(taken, origins.school, held.passport) }),
      ...(kind === "embedding" ? { resourceTypes: tells("requested").map(({ type }) => type) } : {}),
      shown: observed.shown,
      contexts: observed.contexts,
      ...(killed ? { chromeAfterTheKill: left === 0 ? "ended" : "stayed" } : {}),
      ...(whileOpen === undefined || afterTheEnd === undefined || others === undefined
        ? {}
        : { keyIn: { profileWhileOpen: whileOpen, profileAfterTheEnd: afterTheEnd, targets: holdsPiece(Buffer.from((looked?.names ?? []).join("\n")), secrets), output: secretsLeft, otherFiles: others } }),
      ...(picture === undefined ? {} : { picture }),
      profileGone: !existsSync(directory),
      errors: looked?.errors ?? [],
      ...(looked === undefined ? {} : { slowestAnswerMs: looked.slowestAnswerMs }),
    };
  };

  const results: Array<Result> = [];

  const all = async (list: ReadonlyArray<Job>, slots = jobs) => {
    const open = [...list];
    const work = async (slot: number) => {
      for (let job = open.shift(); job !== undefined; job = open.shift()) {
        for (let attempt = 1; attempt <= (job.kind === "lostClick" ? 1 : repeats); attempt++) {
          const result = await tried(job, slot);
          results.push(result);
          const { case: id, variation, kind, fault, number, starts, startedAfterMs, unmet, invalid } = result;
          say(`${id} ${variation}, ${kind} ${fault ?? ""}#${number}: ${invalid === undefined ? `${starts} starts${startedAfterMs === undefined ? "" : ` after ${startedAfterMs} ms`}` : `INVALID, ${invalid}`}${unmet.length === 0 ? "" : `, UNMET: ${unmet.join("; ")}`}`);
          if (result.valid) break;
        }
      }
    };
    await Promise.all(Array.from({ length: slots }, (_, slot) => work(slot)));
  };

  return { all, results, version: () => version, holders, longestStart: () => longestStart, linesOf };
};

const rowsOf = (results: ReadonlyArray<Result>, asked: ReadonlyArray<Job>) => {
  const nameOf = (one: { readonly kind: Kind; readonly fault?: string }, id: string, variation: string) => [id, variation, one.kind, one.fault ?? ""].join("|");
  return [...new Set(asked.map((job) => nameOf(job, job.one.id, job.one.variation)))].map((name) => {
    const [id, variation, kind, fault] = name.split("|");
    const all = results.filter((result) => nameOf(result, result.case, result.variation) === name);
    const counted = all.filter((result) => result.valid);
    return {
      case: id,
      variation,
      kind,
      ...(fault === "" ? {} : { fault }),
      asked: asked.filter((job) => nameOf(job, job.one.id, job.one.variation) === name).length,
      runs: counted.length,
      starts: counted.reduce((sum, { starts = 0 }) => sum + starts, 0),
      runsWithStart: counted.filter(({ starts = 0 }) => starts > 0).length,
      invalid: all.length - counted.length,
      whyInvalid: [...new Set(all.flatMap(({ invalid }) => (invalid === undefined ? [] : [invalid])))],
      unmet: [...new Set(all.flatMap(({ unmet }) => unmet))],
    };
  });
};

const main = async (root: string) => {
  const pictures = `${out.replace(/\.json$/, "")}-pictures`;
  mkdirSync(pictures, { recursive: true });
  const { executable } = await run(locate);
  const programs = await register(path.join(root, "programs"));
  const site = await serveAppScheme(path.join(root, "certificate"));
  const abandon = () => void programs.remove().finally(() => process.exit(130));
  process.once("SIGINT", abandon);
  process.once("SIGTERM", abandon);
  const report: Record<string, unknown> = { system: systemName(), chrome: "", bun: Bun.version, startedAt: new Date().toISOString() };
  const asked: Array<Job> = [];
  let probe: ReturnType<typeof probing> | undefined;
  let done = false;
  try {
    const opened = [];
    for (const scheme of schemes) {
      const before = Date.now();
      const code = await programs.open(`${scheme}://x`);
      const started = await until(() => programs.lines().some((line) => line.startsWith(`${scheme}://x`)), startWithin);
      opened.push({ address: `${scheme}://x`, exit: code, started, afterMs: Date.now() - before });
      say(`the system opens ${scheme}://x: ${started ? "started" : "NO START"}`);
    }
    report["openedByTheSystem"] = opened;
    if (opened.some(({ started }) => !started)) {
      report["stopped"] = "the program does not start when the system opens its address";
      return 2;
    }
    probe = probing(site, programs, executable, root, pictures);
    const { all, results } = probe;

    const embeddings = embeddingsFor(site.origins).map(
      ({ variation, visit, begin }): Job => ({
        kind: "embedding",
        way: { ...withoutInterception, reach: "everySession", preloads: true },
        number: 1,
        one: { id: "12", variation, runs: 1, visit, begin, steps: [{ at: "start", click: "button" }], awaits: "key", settlesOn: "start", control: undefined, faults: [], unmet: () => [] },
      }),
    );
    asked.push(...embeddings);
    await all(embeddings);
    report["pattern"] = "every type of request, on the session of the browser";

    const cases = casesFor(site.origins, schemes[0], schemes[1]).filter(({ id }) => chosen === undefined || chosen.includes(id));
    const controls = cases.flatMap((one): ReadonlyArray<Job> => (one.control === undefined ? [] : [{ kind: "control", way: one.control, one, number: 1 }]));
    const faults = cases.flatMap((one) => one.faults.map(({ name, way }): Job => ({ kind: "fault", fault: name, way: way, one, number: 1 })));
    const guarded = cases.flatMap((one) => Array.from({ length: options.runs === undefined || one.runs === 0 ? one.runs : Number(options.runs) }, (_, index): Job => ({ kind: "on", way: wayOne, one, number: index + 1 })));
    const lost = cases.flatMap((one): ReadonlyArray<Job> => (one.losesClick === true ? [{ kind: "lostClick", way: wayOne, one, number: 1 }] : []));
    asked.push(...controls, ...faults, ...lost, ...guarded);
    const groups = [controls, faults, lost, guarded] as const;
    for (const some of groups) await all(some.filter(({ one }) => one.alone !== true));
    for (const some of groups) await all(some.filter(({ one }) => one.alone === true), 1);
    done = true;
  } finally {
    await site.stop();
    const lines = programs.lines();
    const removed = await programs.remove();
    say(`the registrations are gone: ${removed.gone}`);
    const results = probe?.results ?? [];
    const rows = rowsOf(results, asked);
    const known = new Set((probe?.holders ?? []).flatMap((held) => probe?.linesOf(held) ?? []));
    const strangers = lines.filter((line) => !known.has(line) && !schemes.some((scheme) => line.startsWith(`${scheme}://x`) && !line.includes("run=")));
    const guarded = rows.filter(({ kind }) => kind === "on");
    const complete = done && rows.every(({ kind, asked: wanted, runs }) => kind === "lostClick" || runs === wanted);
    const met = rows.every(({ unmet }) => unmet.length === 0) && strangers.length === 0 && removed.gone;
    const longestStartNow = probe?.longestStart() ?? 0;
    const text = () => JSON.stringify({ ...report, rows, results }, null, 2);
    Object.assign(report, {
      chrome: probe?.version() ?? "",
      endedAt: new Date().toISOString(),
      longestStartMs: longestStartNow,
      registrationsRemoved: removed,
      linesOfNoRun: strangers.length,
      complete,
      answer: !met ? "no" : complete ? "yes" : "open",
      watchedAfterTheTriggerMs: Math.max(calm, longestStartNow > calm / 2 ? longestStartNow * 2 : 0),
      withTheInterception: { runs: guarded.reduce((sum, { runs }) => sum + runs, 0), starts: guarded.reduce((sum, { starts }) => sum + starts, 0) },
    });
    const secrets = (probe?.holders ?? []).flatMap((held) => [...pieces(held.address), ...pieces(held.foreignAddress), held.ticket]);
    report["keysInThisFileOrTheLog"] = holdsPiece(Buffer.from(`${text()}\n${said.join("\n")}`), secrets);
    writeFileSync(out, `${text()}\n`);
    for (const { case: id, variation, kind, fault, runs, starts, invalid, whyInvalid, unmet } of rows) say(`${id} | ${variation} | ${kind}${fault === undefined ? "" : `, ${fault}`} | ${runs} valid runs | ${starts} starts | ${invalid} invalid${whyInvalid.length === 0 ? "" : ` (${whyInvalid.join("; ")})`} | ${unmet.join("; ") || "met"}`);
    say(`${report["answer"]}: ${JSON.stringify(report["withTheInterception"])}, complete ${complete}, keys in the output ${report["keysInThisFileOrTheLog"]}`);
  }
  return report["answer"] === "yes" && report["keysInThisFileOrTheLog"] === false ? 0 : 1;
};

const root = mkdtempSync(path.join(tmpdir(), "ownmcp-app-scheme-"));
const code = await main(root).catch((error: unknown) => {
  console.error(error);
  return 3;
});
await removeOnceReleased(root, 30_000);
process.exit(code);
