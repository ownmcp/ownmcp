import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { onFinish, row, run, script, scratch, tracked, until, verdict, within } from "./harness.ts";
import { launch, long, shown, type Target, targets } from "./installed-targets.ts";
import { extensionFolder, testExtension, testOrigin } from "./test-extension.ts";

const name = "dev.ownmcp.companion";

const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`;

const googleChrome = path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");

const ownPlace = path.join(googleChrome, "NativeMessagingHosts");

const browsers: Partial<Record<NodeJS.Platform, string>> = { linux: "/opt/google/chrome/chrome", win32: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" };

const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

const powershell = (command: string) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: long });

const registryValue = async () => (await powershell(`(Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}' -ErrorAction SilentlyContinue).'(default)'`)).stdout.trim();

const writeRegistryValue = (file: string) => run(["reg.exe", "add", registryKey, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);

const registrationFile = async () => {
  if (process.platform === "win32") return registryValue();
  return process.platform === "darwin" ? path.join(ownPlace, `${name}.json`) : `/etc/opt/chrome/native-messaging-hosts/${name}.json`;
};

type Registration = { readonly file: string; readonly text: string | undefined };

const registered = async (): Promise<Registration> => {
  const file = await registrationFile();
  return { file, text: file !== "" && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined };
};

const isOf = ({ file, text }: Registration, host: string) => {
  if (text === undefined) return false;
  const { path: named, ...rest } = JSON.parse(text);
  return path.resolve(path.dirname(file), named) === host && isDeepStrictEqual(rest, { name, description: rest.description, type: "stdio", allowed_origins: [testOrigin] });
};

const hosts = async () => {
  const listed = process.platform === "win32" ? await powershell(`Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'cmd.exe', 'ownmcp-engine.exe', 'ownmcp-native-host.exe' -and $_.CommandLine -like '*chrome-extension://*' } | ForEach-Object { $_.ProcessId }`) : await run(["pgrep", "-f", "native-host chrome-extension://"]);
  return listed.stdout.split(/\s+/).filter((pid) => pid !== "").map(Number);
};

const worker = `
globalThis.heard = [];
globalThis.returns = false;
globalThis.connect = () => {
  const port = chrome.runtime.connectNative(${JSON.stringify(name)});
  port.onMessage.addListener((message) => heard.push(message));
  port.onDisconnect.addListener(() => {
    heard.push({ ended: chrome.runtime.lastError?.message ?? "" });
    if (returns) setTimeout(connect, 1000);
  });
  port.postMessage({ version: 1, direction: "toDesktop", generation: crypto.randomUUID().replaceAll("-", ""), tag: "status", kind: "note", serves: ["status"] });
  return true;
};
`;

const writeExtension = (folder: string) => {
  fs.mkdirSync(folder);
  onFinish(async () => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "OwnMCP test", version: "1", permissions: ["nativeMessaging"], background: { service_worker: "worker.js" } }));
  fs.writeFileSync(path.join(folder, "worker.js"), worker);
};

type Answer = { readonly id?: number; readonly result?: unknown; readonly error?: { readonly message: string } };

const fieldOf = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

const flags = ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), "about:blank"];

const startChrome = async (folder = extensionFolder, browser = browsers[process.platform] ?? "") => {
  const profile = scratch("chrome");
  if (process.platform === "darwin") fs.symlinkSync(ownPlace, path.join(profile, "NativeMessagingHosts"));
  const pipe = Bun.spawn(["node", path.join(import.meta.dir, "chrome-pipe.mjs"), browser, `--user-data-dir=${profile}`, ...flags], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  tracked(pipe.pid);
  const waiting = new Map<number, (answer: Answer) => void>();
  void (async () => {
    let rest = "";
    for await (const chunk of pipe.stdout.pipeThrough(new TextDecoderStream())) {
      const messages = (rest + chunk).split("\0");
      rest = messages.pop() ?? "";
      for (const text of messages) {
        const answer: Answer = JSON.parse(text);
        if (answer.id !== undefined) waiting.get(answer.id)?.(answer);
      }
    }
  })();
  const pid = Number(new TextDecoder().decode((await within(pipe.stderr.getReader().read(), 30_000, "The start of the browser")).value));
  let calls = 0;
  const send = async (method: string, params: object = {}, sessionId?: string) => {
    calls += 1;
    const id = calls;
    const answered = new Promise<Answer>((resolve) => waiting.set(id, resolve));
    void pipe.stdin.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    void pipe.stdin.flush();
    const { result, error } = await within(answered, 60_000, method);
    waiting.delete(id);
    if (error !== undefined) throw new Error(`${method}: ${error.message}`);
    return result;
  };
  const id = String(fieldOf(await send("Extensions.loadUnpacked", { path: folder }), "id"));
  let target: unknown;
  await until(
    async () => {
      const listed = fieldOf(await send("Target.getTargets"), "targetInfos");
      target = Array.isArray(listed) ? listed.find((entry) => fieldOf(entry, "type") === "service_worker" && String(fieldOf(entry, "url")).includes(id)) : undefined;
      return target !== undefined;
    },
    30_000,
    "The worker of the extension",
  );
  const session = String(fieldOf(await send("Target.attachToTarget", { targetId: fieldOf(target, "targetId"), flatten: true }), "sessionId"));
  const evaluate = async (expression: string) => fieldOf(fieldOf(await send("Runtime.evaluate", { expression, returnByValue: true }, session), "result"), "value");
  await until(async () => (await evaluate("typeof connect")) === "function", 15_000, "The script of the extension");
  const heard = async (): Promise<readonly unknown[]> => {
    const messages = await evaluate("heard");
    return Array.isArray(messages) ? messages : [];
  };
  const connect = async () => {
    const from = (await heard()).length;
    await evaluate("connect()");
    await until(async () => (await heard()).length > from, 30_000, "The first message to the extension").catch(() => undefined);
    return (await heard()).slice(from);
  };
  const end = async () => {
    void pipe.stdin.end();
    await within(pipe.exited, 15_000, "The end of the browser");
  };
  onFinish(end);
  return { id, pid, evaluate, heard, connect, end };
};

const isReady = (message: unknown) => fieldOf(message, "tag") === "status" && fieldOf(message, "engine") === "ready";

const noHosts = (ms: number) =>
  until(async () => (await hosts()).length === 0, ms, "The end of the native hosts").then(
    () => true,
    () => false,
  );

const connectedCase = async (target: Target) => {
  const shell = await launch(target);
  await row("extension: the installed package names its own program and the one extension", async () => {
    const found = await registered();
    return verdict(isOf(found, target.host), JSON.stringify(found));
  });
  const chrome = await startChrome();
  await row("extension: Chrome starts the native host, and the engine answers the extension", async () => {
    const heard = await chrome.connect();
    const started = await hosts();
    return verdict(chrome.id === testExtension && isReady(heard[0]) && started.length > 0, `extension ${chrome.id}, heard ${JSON.stringify(heard)}, processes ${JSON.stringify(started)}`);
  });
  await row("extension: no native host outlives a browser that is killed", async () => {
    process.kill(chrome.pid, "SIGKILL");
    const gone = await noHosts(5_000);
    return verdict(gone, `processes ${JSON.stringify(await hosts())}`);
  });
  const other = path.join(path.dirname(extensionFolder), "ownmcp-other-extension");
  writeExtension(other);
  const second = await startChrome(other);
  await row("extension: another extension starts no native host", async () => {
    const heard = await second.connect();
    const started = await hosts();
    return verdict(second.id !== testExtension && heard.length === 1 && fieldOf(heard[0], "ended") !== undefined && started.length === 0, `extension ${second.id}, heard ${JSON.stringify(heard)}, processes ${JSON.stringify(started)}`);
  });
  await second.end();
  await shell.stop();
};

const edgeCase = async (target: Target) => {
  const shell = await launch(target);
  const browser = await startChrome(extensionFolder, edge);
  await row("extension: a browser that uses the registration of Chrome learns that the engine is ready and nothing else", async () => {
    const heard = await browser.connect();
    await Bun.sleep(5_000);
    const later = await browser.heard();
    return verdict(heard.length === 1 && later.length === 1 && isReady(later[0]), `heard ${JSON.stringify(later)}`);
  });
  await browser.end();
  await shell.stop();
};

const updateCase = async (target: Target, update: () => ReturnType<Target["install"]>, restarts: boolean) => {
  await launch(target);
  const chrome = await startChrome();
  await chrome.evaluate("returns = true");
  await chrome.connect();
  await row("extension: an update leaves the extension connected without a restart of the browser", async () => {
    const before = await chrome.heard();
    const fileBefore = fs.statSync(target.host, { bigint: true }).ino;
    const updated = await update();
    if (restarts) await until(async () => (await chrome.heard()).slice(before.length).some(isReady), 60_000, "The answer of the new engine");
    const later = await chrome.heard();
    const found = await registered();
    const replaced = fs.statSync(target.host, { bigint: true }).ino !== fileBefore;
    return verdict(updated.exitCode === 0 && replaced && isReady(later.at(-1)) && isOf(found, target.host), `${shown(updated)}, program replaced ${replaced}, heard ${JSON.stringify(later)}, ${JSON.stringify(found)}`);
  });
  return chrome;
};

const removalCase = async (target: Target, chrome: Awaited<ReturnType<typeof startChrome>>) => {
  await row("extension: a removal with a live browser leaves no native host and no registration", async () => {
    const removed = await target.remove();
    await Bun.sleep(30_000);
    const [found, started] = [await registered(), await hosts()];
    return verdict(removed.exitCode === 0 && found.text === undefined && (process.platform === "win32" ? found.file === "" : true) && started.length === 0 && !fs.existsSync(target.host), `${shown(removed)}, ${JSON.stringify(found)}, processes ${JSON.stringify(started)}, heard ${JSON.stringify((await chrome.heard()).slice(-3))}`);
  });
  await chrome.end();
};

const foreignCase = async (target: Target) => {
  const file = path.join(scratch("foreign"), `${name}.json`);
  const text = JSON.stringify({ name, description: "Somebody else", path: "C:\\somebody\\else.exe", type: "stdio", allowed_origins: [testOrigin] });
  fs.writeFileSync(file, text);
  await writeRegistryValue(file);
  await row("extension: the registration of another program stays through an installation, an update and a removal", async () => {
    const seen: Registration[] = [];
    for (const step of [target.install, () => run([target.setup ?? "", "/S", "/UPDATE"], { timeoutMs: long }), target.remove]) {
      await step();
      seen.push(await registered());
    }
    return verdict(seen.every((found) => isDeepStrictEqual(found, { file, text })), JSON.stringify(seen));
  });
  await run(["reg.exe", "delete", registryKey, "/f"]);
};

const folderCase = async (target: Target, setup: string) => {
  await target.install();
  const folder = "C:\\OwnMCP second";
  await row("extension: an installation into a second folder names the program there, and its removal takes the registration along", async () => {
    const installed = await run([setup, "/S", `/D=${folder}`], { timeoutMs: long });
    const found = await registered();
    const removed = await run([path.join(folder, "uninstall.exe"), "/S"], { timeoutMs: long });
    await until(async () => !fs.existsSync(path.join(folder, "uninstall.exe")), 120_000, "The removal of the second folder").catch(() => undefined);
    const later = await registered();
    return verdict(installed.exitCode === 0 && removed.exitCode === 0 && isOf(found, path.join(folder, path.basename(target.host))) && later.file === "", `${shown(installed)}, ${JSON.stringify(found)}, ${shown(removed)}, ${JSON.stringify(later)}`);
  });
};

const heldRemovalCase = async (target: Target) => {
  await target.install();
  const reader = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `$file = [IO.File]::Open('${target.engine}', 'Open', 'Read', 'Read'); 'open'; Start-Sleep 600`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  tracked(reader.pid);
  await within(reader.stdout.getReader().read(), 60_000, "The reader of the engine file");
  await row("extension: a removal that stops at a held engine keeps the registration", async () => {
    const before = await registered();
    const removed = await run([path.join(path.dirname(target.shell), "uninstall.exe"), "/S", `_?=${path.dirname(target.shell)}`], { timeoutMs: long });
    const found = await registered();
    return verdict(removed.exitCode !== 0 && isOf(found, target.host) && isDeepStrictEqual(before, found) && fs.existsSync(target.engine), `${shown(removed)}, ${JSON.stringify(found)}`);
  });
  reader.kill();
  await within(reader.exited, 15_000, "The end of the reader");
};

const at = (target: Target, folder: string): Target => {
  const moved = (file: string) => path.join(folder, path.relative(target.payload[0] ?? "", file));
  return { ...target, shell: moved(target.shell), engine: moved(target.engine), host: moved(target.host) };
};

const movedCase = async (target: Target) => {
  const [app = ""] = target.payload;
  const folder = path.join(scratch("moved"), "OwnMCP.app");
  const moved = at(target, fs.realpathSync(path.dirname(folder)) + "/OwnMCP.app");
  fs.renameSync(app, folder);
  const shell = await launch(moved);
  await row("extension: the app registers its new place after a move", async () => {
    const found = await registered();
    return verdict(isOf(found, moved.host), JSON.stringify(found));
  });
  await shell.stop();
  fs.renameSync(folder, app);
};

const foreignFileCase = async (target: Target) => {
  const file = path.join(ownPlace, `${name}.json`);
  const text = JSON.stringify({ name, description: "Somebody else", path: target.host, type: "stdio", allowed_origins: [`chrome-extension://${"b".repeat(32)}/`] });
  fs.writeFileSync(file, text);
  const shell = await launch(target);
  await row("extension: the app leaves the registration of another extension alone", async () => {
    const found = await registered();
    return verdict(found.text === text, JSON.stringify(found));
  });
  await shell.stop();
  fs.rmSync(file);
};

const imageCase = async (target: Target, bundle: string) => {
  const [image = ""] = fs.readdirSync(path.join(bundle, "dmg")).filter((file) => file.endsWith(".dmg"));
  const attached = await run(["hdiutil", "attach", "-readonly", "-nobrowse", path.join(bundle, "dmg", image)], { timeoutMs: long });
  const mount = attached.stdout.match(/\t(\/Volumes\/.+)$/mu)?.[1];
  if (attached.exitCode !== 0 || mount === undefined) throw new Error(`The disk image does not open: ${shown(attached)}`);
  const shell = await launch(at(target, path.join(mount, "OwnMCP.app")));
  await row("extension: the app registers nothing while it runs from the disk image", async () => {
    const found = await registered();
    return verdict(found.text === undefined, JSON.stringify(found));
  });
  await shell.stop();
  await run(["hdiutil", "detach", "-force", mount], { timeoutMs: long });
};

const trashCase = async (target: Target) => {
  const shell = await launch(target);
  const chrome = await startChrome();
  await chrome.connect();
  await shell.stop();
  await chrome.evaluate("returns = true");
  await chrome.connect();
  await row("extension: with the app in the Trash no native host stays, and the one file stays", async () => {
    const waited = await hosts();
    const removed = await target.remove();
    const gone = await noHosts(10_000);
    await Bun.sleep(3_000);
    return verdict(waited.length > 0 && removed.exitCode === 0 && gone && (await hosts()).length === 0 && (await registered()).text !== undefined, `waiting ${JSON.stringify(waited)}, ${shown(removed)}, processes ${JSON.stringify(await hosts())}, file left ${JSON.stringify(await registered())}`);
  });
  await chrome.end();
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs the native package and registers it with Chrome, so it runs only on a disposable CI runner (CI=true).");
  const bundle = path.resolve(process.argv[2] ?? "apps/desktop/target/release/bundle");
  const target = await targets[process.platform]?.(bundle);
  if (target === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const there = await registered();
  if (there.text !== undefined || (process.platform === "win32" && there.file !== "")) throw new Error(`A registration exists before the test: ${JSON.stringify(there)}`);
  if (process.platform === "darwin") fs.mkdirSync(ownPlace, { recursive: true });
  writeExtension(extensionFolder);
  onFinish(async () => {
    await target.remove();
  });
  const { setup, update } = target;
  if (setup !== undefined) {
    await foreignCase(target);
    await folderCase(target, setup);
  }
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  if (process.platform === "darwin") {
    await imageCase(target, bundle);
    await foreignFileCase(target);
  }
  await connectedCase(target);
  if (process.platform === "darwin") {
    await movedCase(target);
    await trashCase(target);
    fs.rmSync(path.join(ownPlace, `${name}.json`), { force: true });
    return;
  }
  if (setup !== undefined) {
    await edgeCase(target);
    await heldRemovalCase(target);
    await target.install();
    await removalCase(target, await updateCase(target, () => run([setup, "/S", "/UPDATE", "/R", "/ARGS"], { timeoutMs: long }), true));
    return;
  }
  if (update !== undefined) await removalCase(target, await updateCase(target, update, false));
});
