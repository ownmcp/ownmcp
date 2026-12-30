import { expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { until } from "./until.ts";

const executable = process.env["OWNMCP_TEST_CHROME"] ?? "/opt/google/chrome/chrome";

const answerWithin = 15_000;

type Fields = Readonly<Record<string, unknown>>;

type Answer = { readonly id?: number; readonly result?: Fields; readonly error?: { readonly message: string } };

type Target = { readonly targetId: string; readonly type: string; readonly url: string };

export const extensionIdOf = (folder: string) => [...createHash("sha256").update(folder).digest("hex").slice(0, 32)].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");

export const mouse = (...steps: ReadonlyArray<string>) => execFileSync("xdotool", steps);

const type = (key: string) => execFileSync("xdotool", ["key", "--clearmodifiers", key]);

export const launchChrome = async (profile: string, folder: string, pins: ReadonlyArray<string>) => {
  const child = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-pipe",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-sandbox",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      `--ignore-certificate-errors-spki-list=${pins.join(",")}`,
      "--host-resolver-rules=MAP *.test 127.0.0.1",
      "--window-size=1200,900",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const [requests, answers] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  const waiting = new Map<number, (answer: Answer) => void>();
  let rest = "";
  let lastId = 0;
  answers.setEncoding("utf8").on("data", (text: string) => {
    const lines = `${rest}${text}`.split("\0");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const answer = JSON.parse(line) as Answer;
      if (answer.id === undefined) continue;
      waiting.get(answer.id)?.(answer);
      waiting.delete(answer.id);
    }
  });

  const call = (method: string, params: Fields = {}, sessionId?: string) =>
    new Promise<Fields>((resolve, reject) => {
      lastId += 1;
      const timer = setTimeout(() => reject(new Error(`Chrome gave no answer to ${method}.`)), answerWithin);
      waiting.set(lastId, ({ result = {}, error }) => {
        clearTimeout(timer);
        if (error === undefined) resolve(result);
        else reject(new Error(`${method}: ${error.message}`));
      });
      requests.write(`${JSON.stringify({ id: lastId, method, params, sessionId })}\0`);
    });

  const targets = async () => (await call("Target.getTargets"))["targetInfos"] as ReadonlyArray<Target>;

  const sessionOn = async (targetId: string) => {
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const session = String(sessionId);
    const evaluate = async (expression: string, extra: Fields = {}) => {
      const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...extra }, session);
      if (exceptionDetails !== undefined) throw new Error(`${expression}: ${JSON.stringify(exceptionDetails)}`);
      return (result as { readonly value?: unknown }).value;
    };
    return { targetId, call: (method: string, params?: Fields) => call(method, params, session), evaluate };
  };

  const pageAt = async (targetId: string) => {
    const session = await sessionOn(targetId);
    const loaded = (address?: string) =>
      until(`loaded page at ${address ?? "its address"}`, async () => {
        const isLoaded = await session.evaluate(`document.readyState === "complete" && location.href !== "about:blank" && ${address === undefined ? "true" : `location.href === ${JSON.stringify(address)}`}`).catch(() => false);
        return isLoaded === true ? true : undefined;
      });
    const isolated = async () => {
      const { frameTree } = await session.call("Page.getFrameTree");
      const { executionContextId } = await session.call("Page.createIsolatedWorld", { frameId: (frameTree as { readonly frame: { readonly id: string } }).frame.id });
      return (expression: string) => session.evaluate(expression, { contextId: executionContextId });
    };
    return {
      ...session,
      loaded,
      isolated,
      activate: () => call("Target.activateTarget", { targetId }),
      close: () => call("Target.closeTarget", { targetId }),
      reload: async () => {
        await session.evaluate("void (globalThis.isBeforeReload = true)");
        await session.call("Page.reload");
        await until("reloaded page", async () => ((await session.evaluate("globalThis.isBeforeReload === undefined && document.readyState === 'complete'").catch(() => false)) === true ? true : undefined));
      },
      goTo: async (url: string) => {
        await session.call("Page.navigate", { url });
        await loaded(url);
      },
    };
  };

  const open = async (url: string) => {
    const { targetId } = await call("Target.createTarget", { url });
    const page = await pageAt(String(targetId));
    await page.loaded().catch(() => undefined);
    return page;
  };

  const { id } = await call("Extensions.loadUnpacked", { path: folder });
  const extension = String(id);

  const targetAt = (what: string, matches: (target: Target) => boolean) => until(what, async () => (await targets()).find(matches));
  const worker = async () => sessionOn((await targetAt("service worker", ({ type, url }) => type === "service_worker" && url.includes(extension))).targetId);
  const inWorker = async (expression: string) => (await worker()).evaluate(expression);

  const endWorker = async () => call("Target.closeTarget", { targetId: (await targetAt("service worker", ({ type, url }) => type === "service_worker" && url.includes(extension))).targetId });

  const popup = async (page: { readonly activate: () => Promise<unknown> }) => {
    await page.activate();
    await until("opened popup", async () => ((await inWorker(`chrome.action.openPopup().then(() => true, () => false)`)) === true ? true : undefined));
    const { targetId } = await targetAt("popup", ({ url }) => url === `chrome-extension://${extension}/popup/popup.html`);
    const session = await sessionOn(targetId);
    const line = async () => String(await session.evaluate(`document.querySelector("#line").textContent`));
    await until("line in the popup", async () => ((await line()) === "" ? undefined : true));
    const press = async (button: "grant" | "start" | "stop") => {
      await until(`enabled button ${button}`, async () => ((await session.evaluate(`document.querySelector("#${button}").disabled`)) === false ? true : undefined));
      await session.evaluate(`document.querySelector("#${button}").click()`, { userGesture: true });
    };
    const says = async (text: string) => {
      await until("such a line", async () => ((await line()).includes(text) ? true : undefined)).catch(() => undefined);
      expect(await line()).toContain(text);
    };
    return { ...session, line, press, says, close: () => call("Target.closeTarget", { targetId }).catch(() => undefined) };
  };

  const origins = async () => (await inWorker("chrome.permissions.getAll().then((all) => all.origins)")) as ReadonlyArray<string>;

  const accepted = async (pattern: string, ask: () => Promise<unknown>) => {
    await ask();
    await Bun.sleep(1_000);
    if ((await origins()).includes(pattern)) return;
    for (const key of ["Tab", "Return"]) {
      type(key);
      await Bun.sleep(300);
    }
    await until(`access to ${pattern}`, async () => ((await origins()).includes(pattern) ? true : undefined));
  };

  const release = async (page: { readonly activate: () => Promise<unknown> }, origin: string) => {
    const opened = await popup(page);
    await accepted(`${origin}/*`, () => opened.press("grant"));
    await opened.close();
  };

  return {
    folder,
    extension,
    call,
    targets,
    open,
    pageAt,
    inWorker,
    endWorker,
    popup,
    origins,
    accepted,
    release,
    close: async () => {
      child.kill("SIGTERM");
      const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
      if ((await Promise.race([ended.then(() => true), Bun.sleep(5_000).then(() => false)])) === false) {
        child.kill("SIGKILL");
        await ended;
      }
    },
  };
};
