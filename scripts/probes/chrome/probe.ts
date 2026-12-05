import assert from "node:assert/strict";
import { appendFileSync, existsSync, fstatSync, closeSync, openSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { launch, profileMembers, ps, windows, type Adapter, type Owner } from "./process.ts";

const chrome = process.env.PROBE_CHROME || (platform() === "linux" ? "/usr/bin/google-chrome-stable" : "");
const result = "probe-chrome.jsonl";
const adapters: Adapter[] = windows ? ["effect", "direct", "native"] : ["effect", "direct"];
const sleep = Bun.sleep;
const timeout = (ms: number) => AbortSignal.timeout(ms);
const now = () => performance.now();
const elapsed = (start: number) => Math.round(now() - start);
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

function emit(row: Record<string, unknown>) {
  const line = JSON.stringify(row);
  console.log(line);
  appendFileSync(result, line + "\n");
}

function system(...args: string[]) {
  const reply = Bun.spawnSync(args, { stderr: "ignore" });
  return reply.exitCode === 0 ? reply.stdout.toString().trim() : "";
}

const installed = windows ? process.env.PROBE_CHROME_VERSION : system(chrome, "--version").match(/Google Chrome (\d+\.\d+\.\d+\.\d+)/)?.[1];
assert(chrome && installed && Number(installed.split(".")[0]) >= 158, `Installed Chrome Stable M158+ required, found ${installed}`);
assert.equal(Bun.version, "1.4.5");
const syntheticRoot = realpathSync(tmpdir());

function profile() {
  return mkdtempSync(join(syntheticRoot, "ownmcp-p22-"));
}

function args(directory: string, extra: string[] = []) {
  return [
    `--user-data-dir=${directory}`, "--remote-debugging-pipe", "--no-first-run",
    "--no-default-browser-check", "--no-startup-window", "--disable-background-networking",
    "--disable-breakpad", "--disable-crash-reporter", `--crash-dumps-dir=${join(directory, "dumps")}`,
    ...(process.env.PROBE_HEADLESS === "1" ? ["--headless=new"] : []),
    ...extra,
  ];
}

async function until<T>(run: () => T | undefined, limit: number) {
  const deadline = now() + limit;
  do {
    const value = run();
    if (value !== undefined) return value;
    await sleep(15);
  } while (now() < deadline);
  return undefined;
}

interface Reply {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

class Cdp {
  #id = 0;
  #buffer = Buffer.alloc(0);
  #pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: unknown) => void }>();
  #end: unknown;
  sent = 0;
  received = 0;
  bytes = 0;
  pendingWrites = 0;
  constructor(readonly owner: Owner) {}
  get pending() { return this.#pending.size; }
  read() {
    this.owner.startReader((data) => {
      this.#buffer = Buffer.concat([this.#buffer, data]);
      let delimiter: number;
      while ((delimiter = this.#buffer.indexOf(0)) >= 0) {
        const frame = this.#buffer.subarray(0, delimiter);
        this.#buffer = this.#buffer.subarray(delimiter + 1);
        this.bytes += frame.length + 1;
        try {
          const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame)) as Reply;
          if (reply.id === undefined) continue;
          this.received++;
          this.#pending.get(reply.id)?.resolve(reply);
        } catch (error) {
          this.end(error);
        }
      }
      if (this.#buffer.length > 2 ** 20) this.end(new Error("Unfinished CDP frame exceeds 1 MiB"));
    }, (error) => this.end(error ?? new Error("End of input")));
  }
  end(error: unknown) {
    this.#end ??= error;
    for (const pending of this.#pending.values()) pending.reject(error);
  }
  async request(method: string, params?: object, sessionId?: string, signal = timeout(15000), dropReply = false) {
    signal.throwIfAborted();
    if (this.#end) throw this.#end;
    const id = ++this.#id;
    const data = Buffer.from(JSON.stringify({ id, method, params, sessionId }) + "\0");
    let abort: () => void;
    const answer = new Promise<Reply>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      this.#pending.set(id, { resolve: dropReply ? () => {} : resolve, reject });
    });
    this.pendingWrites++;
    void this.owner.write(data).then(() => { this.sent++; }, (error) => this.end(error)).finally(() => { this.pendingWrites--; });
    try {
      const reply = await answer;
      if (reply.error) throw new Error(`CDP ${reply.error.code}: ${reply.error.message}`);
      return reply.result;
    } finally {
      signal.removeEventListener("abort", abort!);
      this.#pending.delete(id);
    }
  }
}

async function version(cdp: Cdp) {
  const started = now();
  const before = cdp.bytes;
  const reply = await cdp.request("Browser.getVersion") as { product: string; protocolVersion: string; revision: string };
  assert.equal(reply.product, `Chrome/${installed}`);
  assert.equal(reply.protocolVersion, "1.3");
  assert.match(reply.revision, /^@[a-f\d]{40}$/);
  return { ...reply, firstReplyMs: elapsed(started), bytesUntilReply: cdp.bytes - before };
}

async function targets(cdp: Cdp) {
  const response = await cdp.request("Target.getTargets") as { targetInfos: Array<{ type: string; targetId: string; url: string }> };
  return response.targetInfos.filter(({ type }) => type === "page");
}

async function page(cdp: Cdp, url = "about:blank") {
  const { targetId } = await cdp.request("Target.createTarget", { url, background: true }) as { targetId: string };
  assert.equal((await targets(cdp)).length, 1);
  return targetId;
}

function exitState(directory: string) {
  const preferences = join(directory, "Default", "Preferences");
  if (!existsSync(preferences)) return null;
  const settings = JSON.parse(readFileSync(preferences, "utf8"));
  return { exitType: settings.profile?.exit_type ?? null, exitedCleanly: settings.profile?.exited_cleanly ?? null };
}

async function stop(owner: Owner, cdp?: Cdp, dropReply = false) {
  const started = now();
  let step = 1;
  const command = cdp?.request("Browser.close", undefined, undefined, timeout(5000), dropReply)
    .then(() => "reply", describe);
  let leaderMs = await until(() => owner.alive() ? undefined : elapsed(started), 5000);
  if (leaderMs === undefined) {
    step = 2;
    owner.closePipes();
    owner.force("SIGTERM");
    leaderMs = await until(() => owner.alive() ? undefined : elapsed(started), 5000);
    if (leaderMs === undefined) {
      owner.force("SIGKILL");
      leaderMs = await until(() => owner.alive() ? undefined : elapsed(started), 5000);
    } else if (!windows && owner.members()) {
      const zero = await until(() => owner.members() === 0 ? true : undefined, Math.max(0, 10_000 - elapsed(started)));
      if (!zero) owner.force("SIGKILL");
    }
  }
  const members = await until(() => {
    const count = owner.members();
    return count === 0 || count === null ? { count, zeroMs: count === 0 ? elapsed(started) : null } : undefined;
  }, 25000);
  const closeReply = await command;
  return { step, leaderMs, memberCount: owner.members(), zeroMs: members?.zeroMs, exit: owner.status(), closeReply };
}

async function clean(owner: Owner) {
  if (owner.alive() || owner.members()) {
    owner.closePipes();
    owner.force("SIGKILL");
    await until(() => !owner.alive() && !owner.members() ? true : undefined, 25000);
  }
  await owner.dispose();
}

async function withBrowser(
  adapter: Adapter,
  fields: Record<string, unknown>,
  run: (owner: Owner, cdp: Cdp, directory: string) => Promise<void>,
  options: { hold?: boolean; oneEnd?: boolean; directory?: string; extra?: string[] } = {},
) {
  const directory = options.directory ?? profile();
  const owner = await launch(adapter, chrome, args(directory, options.extra), options.oneEnd ? "request" : "both");
  const cdp = new Cdp(owner);
  Object.assign(fields, { pid: owner.pid, refMode: owner.refMode, profile: directory, creation: owner.creation });
  if (!options.hold) cdp.read();
  try {
    await run(owner, cdp, directory);
  } finally {
    cdp.end(new Error("Probe scope closed"));
    try {
      await clean(owner);
      await until(() => owner.pipeState().fd3Closed !== false && owner.pipeState().fd4Closed !== false ? true : undefined, 1000);
      Object.assign(fields, { ...owner.pipeState(), pending: cdp.pending, pendingWrites: cdp.pendingWrites, sent: cdp.sent, received: cdp.received, bytes: cdp.bytes });
    } finally {
      if (!options.directory) rmSync(directory, { recursive: true, force: true });
    }
  }
}

function requireRelease(fields: Record<string, unknown>) {
  assert.equal(fields.fd3Closed, true);
  assert.equal(fields.fd4Closed, true);
  assert.equal(fields.pending, 0);
  assert.equal(fields.pendingWrites, 0);
}

function assertStopped(shutdown: Awaited<ReturnType<typeof stop>>) {
  assert.notEqual(shutdown.leaderMs, undefined);
  if (shutdown.memberCount !== null) assert.equal(shutdown.memberCount, 0);
}

async function runCase(adapter: string, trial: number, name: string, run: (fields: Record<string, unknown>) => Promise<void>) {
  const fields: Record<string, unknown> = {};
  const started = now();
  let status = "pass";
  let reason: string | undefined;
  try {
    await run(fields);
  } catch (error) {
    status = "fail";
    reason = describe(error);
  }
  emit({ case: name, adapter, trial, status, reason, ...fields, elapsedMs: elapsed(started) });
}

async function routeFixture(cdp: Cdp, fields: Record<string, unknown>) {
  const counters = { sends: 0, originRequests: 0, captures: 0 };
  type FixtureDocument = { uri: string; origin: string; readyState: string };
  const navigation = { origin: "", requests: 0, errorText: null as string | null, document: null as FixtureDocument | null };
  fields.navigation = navigation;
  const marker = "selected-account-p22";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/") {
        navigation.requests++;
        return new Response("fixture", {
          headers: { "Content-Type": "text/html", "Set-Cookie": "account=selected; HttpOnly; SameSite=Strict; Path=/" },
        });
      }
      if (path !== "/account") return new Response(null, { status: 404 });
      counters.originRequests++;
      if (request.headers.get("cookie") !== "account=selected") return new Response("wrong account", { status: 403 });
      return Response.json({ account: "selected", marker });
    },
  });
  const origin = server.url.origin;
  navigation.origin = origin;
  try {
    const targetId = await page(cdp);
    const { sessionId } = await cdp.request("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    const evaluate = async (expression: string) => {
      const reply = await cdp.request("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId) as {
        result: { value?: unknown }; exceptionDetails?: object;
      };
      assert.equal(reply.exceptionDetails, undefined);
      return reply.result.value;
    };
    const { errorText } = await cdp.request("Page.navigate", { url: server.url.href }, sessionId) as { errorText?: string };
    navigation.errorText = errorText ?? null;
    assert(!errorText, `Fixture navigation to ${origin} failed: ${errorText}`);
    const deadline = now() + 5000;
    do {
      const document = await evaluate("({ uri: document.documentURI, origin: location.origin, readyState: document.readyState })") as FixtureDocument;
      navigation.document = document;
      assert(!document.uri.startsWith("chrome-error:"), `Chrome loaded an error document for ${origin}`);
      if (document.origin === origin && document.readyState === "complete") break;
      await sleep(30);
    } while (now() < deadline);
    assert(navigation.document?.origin === origin && navigation.document.readyState === "complete",
      `Fixture document at ${origin} did not reach complete`);
    assert(navigation.requests > 0, "Chrome did not request the fixture document");
    const read = async (binding: { origin: string; account: string; generation: number } | undefined) => {
      if (!binding || binding.account !== "selected" || binding.origin !== origin || binding.generation !== 1) return null;
      const eligible = await evaluate("location.origin") === binding.origin;
      if (!eligible) return null;
      counters.sends++;
      const response = await evaluate('fetch("/account").then((r) => r.json())') as { account: string; marker: string };
      if (response.account !== binding.account) return null;
      counters.captures++;
      return response.marker;
    };
    fields.bindingControls = [];
    const controls = fields.bindingControls as Record<string, unknown>[];
    for (const binding of [undefined, { origin, account: "other", generation: 1 }, { origin: "https://example.invalid", account: "selected", generation: 1 }, { origin, account: "selected", generation: 0 }]) {
      assert.equal(await read(binding), null);
      controls.push({ binding: binding ?? null, ...counters });
      assert.deepEqual(counters, { sends: 0, originRequests: 0, captures: 0 });
    }
    const selected = await read({ origin, account: "selected", generation: 1 });
    fields.route = { origin, selected, ...counters };
    assert.equal(selected, marker);
    assert.deepEqual(counters, { sends: 1, originRequests: 1, captures: 1 });
  } finally {
    await server.stop(true);
  }
}

async function breakBlockedWrite(owner: Owner, fields: Record<string, unknown>) {
  const request = Buffer.from(JSON.stringify({ id: 9001, method: "Browser.getVersion", params: { fixture: "a".repeat(1048576) } }) + "\0");
  process.kill(owner.pid, "SIGSTOP");
  const stopped = await until(() => ps().find(({ pid, stat }) => pid === owner.pid && stat.startsWith("T")), 5000);
  assert(stopped, "Chrome did not stop before writing to fd 3");
  fields.peerStopped = true;
  assert.equal(owner.fd3PendingBytes(), 0);
  fields.pendingAtPeerDeath = false;

  for (let attempt = 1; attempt <= 16; attempt++) {
    const write = owner.write(request);
    let settled = false;
    void write.then(() => { settled = true; }, () => { settled = true; });
    fields.bytesOffered = attempt * request.length;
    const boundary = await until(() => {
      if (settled) return "settled";
      const bytes = owner.fd3PendingBytes();
      if (!bytes) return undefined;
      fields.fd3PendingBytesAtPeerDeath = bytes;
      fields.pendingAtPeerDeath = true;
      owner.force("SIGKILL");
      return "blocked";
    }, 5000);
    assert(boundary, "Write did not reach Chrome fd 3");
    if (boundary === "settled") {
      await write;
      continue;
    }
    const outcome = await Promise.race([write.then(() => "success", describe), sleep(5000).then(() => "timeout")]);
    fields.writeError = outcome;
    assert.notEqual(outcome, "success");
    assert.notEqual(outcome, "timeout");
    return;
  }
  assert.fail("Chrome fd 3 did not backpressure within 16 writes");
}

async function mainCases(adapter: Adapter, trial: number) {
  await runCase(adapter, trial, "open-page-stop", async (fields) => {
    const directory = profile();
    try {
      await withBrowser(adapter, fields, async (owner, cdp) => {
        fields.version = await version(cdp);
        assert.equal((await targets(cdp)).length, 0);
        await page(cdp);
        fields.openPages = (await targets(cdp)).length;
        fields.membersBefore = owner.members();
        const shutdown = await stop(owner, cdp);
        fields.stop = shutdown;
        fields.profileExit = exitState(directory);
        fields.profileMembersAfter = await profileMembers(directory);
        assertStopped(shutdown);
        assert.equal(shutdown.step, 1, "Regular open-page stop required step 2");
        assert.deepEqual(fields.profileMembersAfter, []);
      }, { directory });
      requireRelease(fields);
      const restart: Record<string, unknown> = {};
      fields.restart = restart;
      await withBrowser(adapter, restart, async (owner, cdp) => {
        restart.version = await version(cdp);
        restart.pages = (await targets(cdp)).length;
        restart.stop = await stop(owner, cdp);
      }, { directory });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await runCase(adapter, trial, "held-reader", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      const request = version(cdp);
      void request.catch(() => {});
      await sleep(500);
      fields.held = { ms: 500, pending: cdp.pending, received: cdp.received, sent: cdp.sent };
      assert.equal(cdp.received, 0);
      assert.equal(cdp.pending, 1);
      cdp.read();
      fields.version = await request;
      fields.stop = await stop(owner, cdp);
    }, { hold: true });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "broken-write", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      if (!windows) {
        await breakBlockedWrite(owner, fields);
      } else {
        owner.force("SIGKILL");
        assert(await until(() => owner.alive() ? undefined : true, 5000));
        await assert.rejects(owner.write(Buffer.from('{"id":9001,"method":"Browser.getVersion"}\0')), (error: unknown) => {
          fields.writeError = describe(error);
          return true;
        });
      }
      fields.stop = await stop(owner);
      assertStopped(fields.stop as Awaited<ReturnType<typeof stop>>);
    });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "cancel-pending", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      const abort = new AbortController();
      const held = cdp.request("Browser.getVersion", undefined, undefined, abort.signal, true);
      void held.catch(() => {});
      assert.equal(cdp.pending, 1);
      await until(() => cdp.pendingWrites === 0 ? true : undefined, 1000);
      abort.abort(new Error("Probe cancellation"));
      await assert.rejects(held, /Probe cancellation/);
      assert.equal(cdp.pending, 0);
      fields.cancelled = 1;
      fields.next = await version(cdp);
      if (adapter === "effect") {
        await owner.dispose();
        fields.scopedChildExited = !owner.alive();
        assert.equal(fields.scopedChildExited, true);
      } else {
        fields.stop = await stop(owner, cdp);
      }
    });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "setup-failure", async (fields) => {
    await withBrowser(adapter, fields, async (owner, _cdp, directory) => {
      fields.setupError = "injected after spawn, before reader";
      if (adapter === "effect") {
        await owner.dispose();
        fields.scopeExited = !owner.alive();
      } else {
        owner.closePipes();
        owner.force("SIGKILL");
        await until(() => !owner.alive() && !owner.members() ? true : undefined, 25000);
        fields.scopeExited = !owner.alive();
      }
      fields.membersAfter = owner.members();
      fields.profileMembersAfter = await profileMembers(directory);
      assert.equal(fields.scopeExited, true);
      assert.deepEqual(fields.profileMembersAfter, []);
      if (fields.membersAfter !== null) assert.equal(fields.membersAfter, 0);
    }, { hold: true });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "rejected-request", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      await assert.rejects(cdp.request("Probe.fixtureUnknownMethod"), /CDP -32601/);
      fields.rejections = 1;
      fields.next = await version(cdp);
      fields.stop = await stop(owner, cdp);
    });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "one-end", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      await assert.rejects(cdp.request("Browser.getVersion", undefined, undefined, timeout(2500)), (error: unknown) => {
        fields.error = describe(error);
        return true;
      });
      fields.stop = await stop(owner);
      assert.equal(cdp.received, 0);
    }, { oneEnd: true, hold: true });
  });

  await runCase(adapter, trial, "end-of-input", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      const pending = cdp.request("Browser.getVersion", undefined, undefined, timeout(5000), true);
      void pending.catch(() => {});
      await until(() => cdp.pendingWrites === 0 ? true : undefined, 1000);
      owner.closeInput();
      await assert.rejects(pending, /End of input|fromReadable/);
      fields.stop = await stop(owner);
      assertStopped(fields.stop as Awaited<ReturnType<typeof stop>>);
    });
    requireRelease(fields);
    assert.equal(fields.eof, true);
  });

  await runCase(adapter, trial, "dedicated-account-route", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      await routeFixture(cdp, fields);
      fields.stop = await stop(owner, cdp);
    });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "occupied-profile-and-writer-fence", async (fields) => {
    const directory = profile();
    const unrelated: Record<string, unknown> = {};
    const occupied: Record<string, unknown> = {};
    fields.unrelated = unrelated;
    fields.occupied = occupied;
    try {
      await withBrowser(adapter, unrelated, async (outside, outsideCdp) => {
        unrelated.version = await version(outsideCdp);
        await withBrowser(adapter, occupied, async (owner, cdp) => {
          occupied.version = await version(cdp);
          await page(cdp);
          const witnesses = await profileMembers(directory);
          fields.held = witnesses;
          assert(witnesses.includes(owner.pid));
          const attempt = async (attemptFields: Record<string, unknown>) => {
            const holders = await profileMembers(directory);
            if (holders.length) return { error: "unverified occupied profile", profile: directory, launches: 0, terminations: 0, holders };
            await withBrowser(adapter, attemptFields, async (successor, nextCdp) => {
              attemptFields.version = await version(nextCdp);
              attemptFields.stop = await stop(successor, nextCdp);
            }, { directory });
            return { launches: 1, terminations: 0 };
          };
          const blocked = await attempt({});
          fields.blocked = blocked;
          assert.deepEqual([blocked.launches, blocked.terminations], [0, 0]);
          assert(owner.alive());
          const witnessFile = join(directory, "held-writer");
          const writer = Bun.spawn([process.execPath, import.meta.path, "--writer", witnessFile, `--user-data-dir=${directory}`], {
            stdout: "ignore", stderr: "inherit", stdin: "ignore",
          });
          try {
            assert(await until(() => existsSync(witnessFile) ? true : undefined, 5000));
            fields.occupiedStop = await stop(owner, cdp);
            const secondAttempt = await attempt({});
            fields.afterLeaderExit = secondAttempt;
            assert.deepEqual([secondAttempt.launches, secondAttempt.terminations], [0, 0]);
            assert(secondAttempt.holders?.includes(writer.pid), "Writer fence did not identify the surviving fixture");
          } finally {
            writer.kill("SIGKILL");
            fields.lastWriterExit = await writer.exited;
          }
          fields.remainingWriters = await profileMembers(directory);
          assert.deepEqual(fields.remainingWriters, []);
          const successor: Record<string, unknown> = {};
          fields.successor = successor;
          assert.equal((await attempt(successor)).launches, 1);
          assert(outside.alive());
          fields.unrelatedAfter = await version(outsideCdp);
          unrelated.stop = await stop(outside, outsideCdp);
        }, { directory });
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

async function abruptOwner(adapter: Adapter, trial: number, atCreation: boolean) {
  const name = atCreation ? "parent-death-at-creation" : "parent-exit";
  await runCase(adapter, trial, name, async (fields) => {
    const directory = profile();
    const marker = join(directory, "owner.json");
    const owner = Bun.spawn([process.execPath, import.meta.path, "--owner", adapter, directory, marker, String(atCreation)], {
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    let observed: { pid: number; creation: Record<string, unknown>; members: number | null; memberPids: number[] | null } | undefined;
    try {
      observed = await until(() => {
        if (!existsSync(marker)) return undefined;
        try { return JSON.parse(readFileSync(marker, "utf8")); } catch { return undefined; }
      }, 20000);
      assert(observed, "Owner did not reach milestone");
      fields.beforeExit = observed;
      if (atCreation) {
        assert.equal(observed.creation.windowsJobAtCreation, true);
        assert.equal(observed.members, 1);
      }
      const alive = windows ? (await import("./win.ts")).processAliveWindows : (pid: number) => ps().some((entry) => entry.pid === pid);
      assert(alive(observed.pid));
      const started = now();
      owner.kill("SIGKILL");
      fields.ownerExit = await owner.exited;
      fields.ownerExitMs = elapsed(started);
      const chromePid = observed.pid;
      fields.leaderGoneMs = await until(() => alive(chromePid) ? undefined : elapsed(started), 25000);
      assert.notEqual(fields.leaderGoneMs, undefined);
      if (!windows) {
        fields.groupZeroMs = await until(() => ps().some((entry) => entry.group === chromePid) ? undefined : elapsed(started), 25000);
        assert.notEqual(fields.groupZeroMs, undefined);
      }
      if (observed.memberPids) {
        const pids = observed.memberPids;
        fields.initialMembersGoneMs = await until(() => pids.some(alive) ? undefined : elapsed(started), 25000);
        assert.notEqual(fields.initialMembersGoneMs, undefined);
      }
      fields.writersAfter = await profileMembers(directory);
      fields.writerReleaseMs = elapsed(started);
      assert.deepEqual(fields.writersAfter, []);
      fields.profileExit = exitState(directory);
      if (!atCreation) {
        const successor: Record<string, unknown> = {};
        fields.successor = successor;
        await withBrowser(adapter, successor, async (next, cdp) => {
          successor.version = await version(cdp);
          successor.stop = await stop(next, cdp);
        }, { directory });
      }
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      if (observed && !windows && ps().some(({ group }) => group === observed!.pid)) {
        try { process.kill(-observed.pid, "SIGKILL"); } catch {}
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

async function ownerMain(adapter: Adapter, directory: string, marker: string, atCreation: boolean) {
  const owner = await launch(adapter, chrome, args(directory), "both", { suspended: atCreation });
  if (!atCreation) {
    const cdp = new Cdp(owner);
    cdp.read();
    await version(cdp);
    await page(cdp);
  }
  writeFileSync(marker, JSON.stringify({ pid: owner.pid, creation: owner.creation, members: owner.members(), memberPids: owner.memberPids() }));
  setInterval(() => {}, 1000);
}

async function specialWindows(trial: number) {
  const { launchWindows } = await import("./win.ts");
  for (const [test, assignment] of [["failed-job-assignment", "invalid"], ["incompatible-nested-job", "incompatible"]] as const) {
    await runCase("native", trial, test, async (fields) => {
      const directory = profile();
      try {
        const attempt = launchWindows(chrome, args(directory), { assignment, suspended: true });
        if (attempt.kind === "process") {
          attempt.dispose();
          throw new Error("CreateProcessW accepted the job control");
        }
        Object.assign(fields, attempt, { profile: directory, writers: await profileMembers(directory) });
        assert.equal(attempt.accounting.total, 0);
        assert.equal(attempt.accounting.active, 0);
        assert.deepEqual(fields.writers, []);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
  await runCase("native", trial, "at-creation-job-and-selective-inheritance", async (fields) => {
    await withBrowser("native", fields, async (owner, cdp) => {
      fields.version = await version(cdp);
      const { windowsJobAtCreation, jobAtCreation, inherited } = owner.creation as {
        windowsJobAtCreation: boolean; jobAtCreation: { total: number; active: number };
        inherited: Record<string, { present: boolean; type?: number }>;
      };
      assert.equal(windowsJobAtCreation, true);
      assert.deepEqual([jobAtCreation.total, jobAtCreation.active], [1, 1]);
      assert.deepEqual([inherited.fd3.type, inherited.fd4.type], [3, 3]);
      for (const name of ["parentWriter", "parentReader", "sentinel", "job"]) assert.equal(inherited[name].present, false);
      fields.stop = await stop(owner, cdp);
      assertStopped(fields.stop as Awaited<ReturnType<typeof stop>>);
    });
    requireRelease(fields);
  });
  await abruptOwner("native", trial, true);
}

async function forcedAndLost(adapter: Adapter, trial: number) {
  await runCase(adapter, trial, "lost-close-reply", async (fields) => {
    await withBrowser(adapter, fields, async (owner, cdp, directory) => {
      fields.version = await version(cdp);
      await page(cdp);
      fields.openPages = 1;
      const shutdown = await stop(owner, cdp, true);
      fields.stop = shutdown;
      fields.profileExit = exitState(directory);
      assertStopped(shutdown);
      assert.equal(shutdown.step, 1);
    });
    requireRelease(fields);
  });

  await runCase(adapter, trial, "forced-stop", async (fields) => {
    if (windows && adapter !== "native") {
      fields.windowsJobAtCreation = false;
      throw new Error("Stock spawner does not own a Windows job");
    }
    const directory = profile();
    try {
      await withBrowser(adapter, fields, async (owner, cdp) => {
        fields.version = await version(cdp);
        await page(cdp);
        fields.openPages = 1;
        const shutdown = await stop(owner);
        fields.stop = shutdown;
        fields.profileExit = exitState(directory);
        assertStopped(shutdown);
        assert.equal(shutdown.step, 2);
        assert.deepEqual(await profileMembers(directory), []);
      }, { directory });
      requireRelease(fields);
      const restart: Record<string, unknown> = {};
      fields.restart = restart;
      await withBrowser(adapter, restart, async (owner, cdp) => {
        restart.version = await version(cdp);
        restart.pages = (await targets(cdp)).length;
        restart.stop = await stop(owner, cdp);
      }, { directory });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

async function shimCase(trial: number) {
  const directory = profile();
  const marker = join(directory, "shell-started.txt");
  try {
    await runCase("effect", trial, "detached-unreferenced-shim-start", async (fields) => {
      const shim = Bun.spawn([process.execPath, import.meta.path, "--shim", marker], {
        stdin: "ignore", stdout: "ignore", stderr: "inherit",
      });
      fields.shimExit = await shim.exited;
      fields.markerAtShimExit = existsSync(marker);
      assert.equal(fields.shimExit, 0);
      assert.equal(fields.markerAtShimExit, false);
      fields.shellStarted = await until(() => existsSync(marker) ? readFileSync(marker, "utf8") : undefined, 5000);
      assert.equal(fields.shellStarted, "shell survived shim exit");
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function shimMain(marker: string) {
  const { Effect } = await import("../../../apps/engine/node_modules/effect/dist/index.js");
  const { ChildProcess } = await import("../../../apps/engine/node_modules/effect/dist/process/index.js");
  const { BunServices } = await import("../../../apps/engine/node_modules/@effect/platform-bun/dist/index.js");
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const worker = yield* ChildProcess.make(process.execPath, [import.meta.path, "--shell", marker], {
      detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    yield* worker.unref;
  })).pipe(Effect.provide(BunServices.layer)));
}

async function desktopChecks() {
  const adapter: Adapter = windows ? "native" : "effect";
  let anchor: Bun.Subprocess | undefined;
  let getForeground: () => unknown;
  if (windows) {
    const { foregroundWindows } = await import("./win.ts");
    getForeground = foregroundWindows;
  } else if (platform() === "darwin") {
    getForeground = () => system("osascript", "-l", "JavaScript", "-e",
      'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier');
  } else {
    if (process.env.DISPLAY) anchor = Bun.spawn(["xterm", "-title", "P2.2 foreground anchor"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    getForeground = () => {
      const value = system("xprop", "-root", "_NET_ACTIVE_WINDOW").match(/0x[a-f\d]+$/)?.[0];
      return value && value !== "0x0" ? value : null;
    };
  }
  try {
    const before = process.env.PROBE_HEADLESS === "1" ? undefined : await until(() => getForeground() || undefined, 6000);
    if (before === undefined) {
      const reason = "Runner exposes no observable interactive foreground window";
      emit({ case: "focus-20-starts", adapter, status: "not run", reason });
      emit({ case: "real-crash-reports", adapter, status: "not run", reason });
      return;
    }
    let starts = 0;
    let focusTakes = 0;
    const observations: Record<string, unknown>[] = [];
    await runCase(adapter, 0, "focus-20-starts", async (fields) => {
      fields.observations = observations;
      for (let index = 0; index < 20; index++) {
        const entry: Record<string, unknown> = { before: getForeground() };
        observations.push(entry);
        const observe = () => {
          const observed = getForeground();
          if (observed && JSON.stringify(observed) !== JSON.stringify(entry.before)) entry.changedTo ??= observed;
        };
        const observing = setInterval(observe, platform() === "darwin" ? 200 : 50);
        try {
          await withBrowser(adapter, entry, async (owner, cdp) => {
            entry.version = await version(cdp);
            starts++;
            observe();
            await sleep(100);
            if (entry.changedTo) focusTakes++;
            entry.stop = await stop(owner, cdp);
          });
        } finally {
          clearInterval(observing);
        }
      }
      Object.assign(fields, { starts, focusTakes, display: process.env.DISPLAY, flags: "--no-startup-window" });
      assert.deepEqual([starts, focusTakes], [20, 0]);
    });

    await runCase(adapter, 0, "real-crash-reports", async (fields) => {
      const directory = profile();
      const home = process.env.HOME || process.env.USERPROFILE || syntheticRoot;
      const locations = windows
        ? [join(process.env.LOCALAPPDATA ?? home, "Google", "Chrome", "User Data", "Crashpad"), join(process.env.LOCALAPPDATA ?? home, "CrashDumps")]
        : platform() === "darwin"
        ? [join(home, "Library", "Application Support", "Google", "Chrome", "Crashpad"), join(home, "Library", "Logs", "DiagnosticReports")]
        : [join(home, ".config", "google-chrome", "Crash Reports"), "/var/crash"];
      locations.push(join(directory, "dumps"), join(directory, "Crashpad"), join(directory, "Crash Reports"));
      const list = (location: string) => existsSync(location)
        ? readdirSync(location, { recursive: true, encoding: "utf8" }).filter((path) => /\.(dmp|ips|crash|core)$/i.test(path))
        : [];
      const initial = locations.map(list);
      const marker = `p22-crash-${crypto.randomUUID()}`;
      try {
        await withBrowser(adapter, fields, async (owner, cdp) => {
          fields.version = await version(cdp);
          await page(cdp, `data:text/plain,${marker}`);
          fields.openPages = 1;
          void cdp.request("Browser.crash").catch(() => {});
          const dispatched = now();
          fields.leaderExitMs = await until(() => owner.alive() ? undefined : elapsed(dispatched), 10000);
          fields.leaderExitStatus = owner.status();
          assert.notEqual(fields.leaderExitMs, undefined);
          await sleep(3000);
          const dumps = await Promise.all(locations.map(async (location, index) => {
            const newest = list(location).filter((path) => !initial[index].includes(path));
            const newlySeen = await Promise.all(newest.map(async (path) => {
              try {
                const file = Bun.file(join(location, path));
                const bytes = Buffer.from(await file.slice(0, 16 * 1024 * 1024).arrayBuffer());
                return { path, fileBytes: file.size, checkedBytes: bytes.length, markerInRawBytes: bytes.includes(marker) };
              } catch (error) {
                return { path, readError: describe(error) };
              }
            }));
            return { location, kind: index === 0 ? "everyday-Chrome" : index === 1 ? "OS-managed" : "probe", newlySeen };
          }));
          fields.dumps = dumps;
          fields.osCrashDestinationStatus = "3 s observation window, report delivery and uploads unverified";
          fields.profileExit = exitState(directory);
          assert(dumps.filter(({ kind }) => kind !== "OS-managed").every(({ newlySeen }) => newlySeen.length === 0),
            "A dump appeared in the everyday Chrome or probe destination");
        }, { directory, extra: [`--ownmcp-p22-crash-marker=${marker}`] });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  } finally {
    anchor?.kill();
  }
}

if (process.argv[2] === "--owner") {
  await ownerMain(process.argv[3] as Adapter, process.argv[4], process.argv[5], process.argv[6] === "true");
} else if (process.argv[2] === "--shim") {
  await shimMain(process.argv[3]);
} else if (process.argv[2] === "--writer") {
  const file = openSync(process.argv[3], "wx");
  try {
    setInterval(() => { fstatSync(file); }, 1000);
    await new Promise(() => {});
  } finally {
    closeSync(file);
  }
} else if (process.argv[2] === "--shell") {
  await sleep(1500);
  writeFileSync(process.argv[3], "shell survived shim exit");
} else {
  rmSync(result, { force: true });
  const engineRequire = createRequire(new URL("../../../apps/engine/package.json", import.meta.url));
  const bunPackage = engineRequire.resolve("@effect/platform-bun/package.json");
  const sharedRequire = createRequire(bunPackage);
  for (const metadata of [engineRequire.resolve("effect/package.json"), bunPackage, sharedRequire.resolve("@effect/platform-node-shared/package.json")]) {
    assert.equal(JSON.parse(readFileSync(metadata, "utf8")).version, "4.2.0");
  }
  emit({ case: "environment", platform: platform(), arch: arch(), osRelease: release(), runnerImage: process.env.ImageVersion,
    chrome, product: "Google Chrome", version: installed, channel: "Stable", bun: Bun.version, effect: "4.2.0",
    head: process.env.GITHUB_SHA ?? system("git", "rev-parse", "HEAD"), runId: process.env.GITHUB_RUN_ID, headless: process.env.PROBE_HEADLESS === "1",
  });
  for (let trial = 1; trial <= Number(process.env.PROBE_TRIALS ?? 3); trial++) {
    for (const adapter of adapters) {
      await mainCases(adapter, trial);
      await forcedAndLost(adapter, trial);
      await abruptOwner(adapter, trial, false);
    }
    if (windows) await specialWindows(trial);
    await shimCase(trial);
  }
  if (process.env.PROBE_SKIP_GUI !== "1") await desktopChecks();
}
