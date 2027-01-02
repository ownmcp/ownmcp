import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renameOnceReleased } from "../../../packages/browser/test/removal.ts";
import { bytesOf, companionListener } from "../test/companion-listener.ts";
import { scratch, within } from "../test/harness.ts";
import { childEnvironment, childTarget, testEngine } from "../test/platform-engine.ts";

const origin = `chrome-extension://${"abcdefghijklmnop".repeat(2)}/`;

const mebibyte = 1024 * 1024;

const everyByte = Uint8Array.from({ length: 256 }, (_, value) => value);

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const standInEngine = async (home: string) => {
  const engine = await companionListener(childTarget(home));
  cleanups.push(engine.close);
  return engine;
};

const start = (home: string, args: readonly string[] = [origin], program = process.execPath) => {
  const child = Bun.spawn([program, ...testEngine, "native-host", ...args], { env: childEnvironment(home), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const [whole, live] = child.stderr.tee();
  const noticed = async (line: string) => {
    let seen = "";
    for await (const text of live.pipeThrough(new TextDecoderStream())) {
      seen += text;
      if (seen.includes(line)) return;
    }
    throw new Error(`The host ended without the line ${line}`);
  };
  return {
    child,
    notices: new Response(whole).text(),
    noticed: (line: string) => within(noticed(line), 8_000, line),
    send: async (bytes: Uint8Array) => {
      await child.stdin.write(bytes);
      await child.stdin.flush();
    },
    gone: (ms: number) => within(child.exited, ms, "The end of the host"),
    lives: () => child.exitCode === null && child.signalCode === null,
  };
};

const linkedHost = async () => {
  const home = scratch("host");
  const engine = await standInEngine(home);
  const arriving = engine.next();
  const host = start(home);
  return { host, link: await arriving };
};

const framed = (size: number, fill: number) => Buffer.concat([new Uint8Array(new Uint32Array([size]).buffer), Buffer.alloc(size, fill)]);

describe("the native host", () => {
  test("passes every byte value and every split of the first 8 bytes on unchanged, in both directions", async () => {
    const { host, link } = await linkedHost();
    const message = Buffer.concat([framed(256, 0), everyByte]);
    const output = host.child.stdout.getReader();
    const input = link.reader();
    for (let place = 1; place < 8; place += 1) {
      for (const part of [message.subarray(0, place), message.subarray(place)]) {
        await host.send(part);
        await Bun.sleep(10);
      }
      expect((await within(bytesOf(input, message.length), 3_000, "The message to the engine")).equals(message)).toBe(true);
      for (const part of [message.subarray(0, place), message.subarray(place)]) {
        await link.duplex.write(part);
        await Bun.sleep(10);
      }
      expect((await within(bytesOf(output, message.length), 3_000, "The message to the extension")).equals(message)).toBe(true);
    }
    expect(link.origin).toBe(origin);
  }, 20_000);

  test("passes the largest message of each direction on", async () => {
    const { host, link } = await linkedHost();
    const [up, down] = [framed(64 * mebibyte, 7), framed(mebibyte, 9)];
    const arrived = bytesOf(link.reader(), up.length);
    await host.send(up);
    expect((await within(arrived, 15_000, "64 MiB")).equals(up)).toBe(true);
    const left = bytesOf(host.child.stdout.getReader(), down.length);
    await link.duplex.write(down);
    expect((await within(left, 5_000, "1 MiB")).equals(down)).toBe(true);
  }, 30_000);

  test("takes the origin from its first argument and ignores the others", async () => {
    const home = scratch("host");
    const engine = await standInEngine(home);
    const arriving = engine.next();
    start(home, [origin, "--parent-window=0", "chrome-extension://other"]);
    expect((await arriving).origin).toBe(origin);
  });

  test.each([
    ["no argument", []],
    ["a web page", ["https://example.org/"]],
    ["31 letters", [`chrome-extension://${"a".repeat(31)}/`]],
    ["no last slash", [`chrome-extension://${"a".repeat(32)}`]],
    ["the origin in the second place", ["--parent-window=0", origin]],
  ])("ends with an error and without a connection for %s", async (_, args) => {
    const home = scratch("host");
    const engine = await standInEngine(home);
    const host = start(home, args);
    expect({ code: await host.gone(5_000), output: await new Response(host.child.stdout).text(), links: engine.links.length, named: (await host.notices).includes(args[0] ?? "chrome-extension") }).toEqual({ code: 1, output: "", links: 0, named: false });
  });

  test("waits in silence for the engine, starts no app, and hands over what the extension sent before", async () => {
    const home = scratch("host");
    const folder = scratch("program");
    const program = path.join(folder, path.basename(process.execPath));
    copyFileSync(process.execPath, program, constants.COPYFILE_FICLONE);
    const started = path.join(folder, "started");
    const app = path.join(folder, "ownmcp-desktop");
    writeFileSync(app, `#!/bin/sh\ntouch '${started}'\n`);
    chmodSync(app, 0o755);
    const host = start(home, [origin], program);
    const early = framed(300, 3);
    await host.send(early);
    await Bun.sleep(1_500);
    const engine = await standInEngine(home);
    const link = await engine.next();
    const arrived = await within(bytesOf(link.reader(), early.length), 3_000, "The early message");
    await link.duplex.write(everyByte);
    const output = await within(bytesOf(host.child.stdout.getReader(), 1), 3_000, "The answer");
    expect({ arrived: arrived.equals(early), output: output.equals(everyByte), started: existsSync(started), links: engine.links.length }).toEqual({ arrived: true, output: true, started: false, links: 1 });
    host.child.stdin.end();
    await host.gone(3_000);
    expect(await host.notices).toBe("");
  }, 20_000);

  test("ends if the extension sends more than 64 KiB while no engine listens", async () => {
    const host = start(scratch("host"));
    await host.send(new Uint8Array(64 * 1024));
    await Bun.sleep(700);
    const before = host.lives();
    await host.send(new Uint8Array(1));
    expect({ before, code: await host.gone(3_000) }).toEqual({ before: true, code: 1 });
  });

  test("waits on while it may not connect, ends once its program file is gone, and goes on while it is linked", async () => {
    const program = (label: string) => {
      const file = path.join(scratch(label), path.basename(process.execPath));
      copyFileSync(process.execPath, file, constants.COPYFILE_FICLONE);
      return file;
    };
    const [waiting, linked] = [program("waiting"), program("linked")];
    const home = scratch("host");
    const engine = await standInEngine(home);
    const arriving = engine.next();
    const second = start(home, [origin], linked);
    const link = await arriving;
    const refusing = scratch("host");
    const target = childTarget(refusing);
    const refusal = "OwnMCP is out of reach: EndpointUnsafe.\n";
    if (target.kind === "socket") {
      mkdirSync(target.directory, { recursive: true });
      chmodSync(target.directory, 0o755);
    }
    const first = start(refusing, [origin], waiting);
    if (target.kind === "socket") await first.noticed(refusal);
    await Bun.sleep(700);
    expect(first.lives()).toBe(true);
    await renameOnceReleased(waiting, `${waiting}.old`);
    await renameOnceReleased(linked, `${linked}.old`);
    expect({ code: await first.gone(8_000), notices: await first.notices }).toEqual({ code: 0, notices: `${target.kind === "socket" ? refusal : ""}The program file is gone.\n` });
    await second.send(everyByte);
    expect((await within(bytesOf(link.reader(), everyByte.length), 3_000, "The message")).equals(everyByte)).toBe(true);
  }, 20_000);

  test("ends with its input while it waits for the engine", async () => {
    const host = start(scratch("host"));
    await host.send(everyByte);
    await Bun.sleep(700);
    host.child.stdin.end();
    expect(await host.gone(3_000)).toBe(0);
  });

  test("ends with its input while it is linked, after the last bytes reached the engine", async () => {
    const { host, link } = await linkedHost();
    const last = framed(4 * mebibyte, 3);
    await host.send(last);
    host.child.stdin.end();
    await Bun.sleep(300);
    const arrived = await within(bytesOf(link.reader()), 3_000, "The end of the link");
    expect({ code: await host.gone(3_000), arrived: arrived.equals(last) }).toEqual({ code: 0, arrived: true });
  });

  test("ends with its input while nobody reads its output", async () => {
    const { host, link } = await linkedHost();
    void link.duplex.write(new Uint8Array(8 * mebibyte)).catch(() => undefined);
    await Bun.sleep(300);
    host.child.stdin.end();
    expect(await host.gone(3_000)).toBe(0);
  });

  test("ends with its input while the engine reads nothing", async () => {
    const { host } = await linkedHost();
    await host.send(new Uint8Array(4 * mebibyte));
    await Bun.sleep(300);
    host.child.stdin.end();
    expect(await host.gone(3_000)).toBe(0);
  });

  test("writes the last bytes of the engine before it ends with the link", async () => {
    const { host, link } = await linkedHost();
    const last = framed(3 * mebibyte, 5);
    void link.duplex.write(last).then(link.duplex.destroy);
    await Bun.sleep(500);
    expect({ output: Buffer.from(await within(new Response(host.child.stdout).arrayBuffer(), 5_000, "The end of the output")).equals(last), code: await host.gone(3_000) }).toEqual({ output: true, code: 0 });
  });

  test("keeps 80 MiB in order for an engine that reads nothing for 1 second", async () => {
    const { host, link } = await linkedHost();
    const messages = Array.from({ length: 80 }, (_, index) => framed(mebibyte - 4, index));
    const sent = (async () => {
      for (const message of messages) await host.send(message);
    })();
    await Bun.sleep(1_000);
    const arrived = await within(bytesOf(link.reader(), 80 * mebibyte), 20_000, "80 MiB");
    await sent;
    expect({ same: arrived.equals(Buffer.concat(messages)), lives: host.lives() }).toEqual({ same: true, lives: true });
  }, 40_000);

  test("ends if an engine reads nothing while its store is full", async () => {
    const { host } = await linkedHost();
    void (async () => {
      for (let index = 0; index < 80; index += 1) await host.send(new Uint8Array(mebibyte));
    })().catch(() => undefined);
    expect(await host.gone(8_000)).toBe(1);
    expect(await host.notices).toBe("OwnMCP stopped taking what the extension sends.\n");
  }, 20_000);
});
