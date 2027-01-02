import type { ActionName, Input, Output } from "@ownmcp.dev/actions/registry";
import { expect, test as base } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { bundled } from "../fixture.ts";
import { askEngine, type Assistant, connectAssistant, startAssistant } from "./connections.ts";
import { claimedPorts } from "./ports.ts";
import { type Shell, shellFor } from "./shell.ts";
import type { Device, Held, Listening, Order, Person, Program, Seeds, Standstill, Start, Trouble } from "./start.ts";

const files = { journal: "storage/dispatch.sqlite", settings: "storage/settings.sqlite", accounts: "fence/fence.db", account_list: "accounts.sqlite", registrations: "storage/registrations.sqlite" };

type StoreFile = keyof typeof files;

const moved = (root: string, store: StoreFile, from: string, to: string, move = renameSync) => {
  for (const side of ["", "-wal", "-shm"]) {
    const file = path.join(root, files[store] + side);
    if (existsSync(file + from)) move(file + from, file + to);
  }
};

const entry = fileURLToPath(new URL("./engine.mts", import.meta.url));

const startedOn = (device: Device, sitePort: number) => async (start: Start) => {
  const child = spawn("bun", [entry, JSON.stringify(start), JSON.stringify(device)], { env: { ...process.env, OWNMCP_FIXTURE_PORT: String(sitePort) }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const said = async () => {
    const { value, done } = await lines.next();
    if (done === true) throw new Error("The engine ended.");
    return value;
  };
  const tell = (order: Order) => void child.stdin.write(`${JSON.stringify(order)}\n`);
  const { endpoint, installation }: Listening = JSON.parse(await said());
  return {
    endpoint,
    installation,
    hold: async (kind: Held) => {
      tell({ do: "hold", kind });
      await said();
      return { reached: said, release: () => tell({ do: "release" }) };
    },
    standStill: async (from: Standstill, seconds: number) => {
      tell({ do: "standStill", from, seconds });
      await said();
      return { movesAgain: said };
    },
    done: (order: Order) => {
      tell(order);
      return said();
    },
    stop: async () => {
      child.stdin.end();
      await exited;
      if (child.exitCode !== 0) throw new Error(`The engine ended with ${child.exitCode}.`);
    },
  };
};

export type Engine = {
  readonly ask: <A extends ActionName>(action: A, input: Input<A>) => Promise<Output<A>>;
  readonly selectorOf: (label: string) => Promise<string>;
  readonly sizeOf: (label: string) => Promise<number>;
  readonly hold: (kind: Held) => Promise<{ readonly reached: () => Promise<string>; readonly release: () => void }>;
  readonly signIn: (subject: string, account?: string) => Promise<string>;
  readonly block: (account: string) => Promise<string>;
  readonly unblock: (account: string) => Promise<string>;
  readonly signsIn: (person: Person) => Promise<string>;
  readonly siteAsksToWait: (seconds: number) => Promise<string>;
  readonly signsOut: () => Promise<string>;
  readonly diskStandsStill: (from: Standstill, seconds: number) => Promise<{ readonly movesAgain: () => Promise<string> }>;
  readonly chromes: () => Promise<number>;
  readonly aMinuteLater: () => Promise<string>;
  readonly mend: () => Promise<string>;
  readonly publish: () => Promise<string>;
  readonly claimEntry: () => Promise<string>;
  readonly releaseEntry: () => Promise<string>;
  readonly breakOffConnect: () => Promise<string>;
  readonly keep: (store: StoreFile) => void;
  readonly lose: (store: StoreFile) => void;
  readonly putBack: (store: StoreFile) => void;
  readonly hadPrivateNetwork: () => void;
  readonly endpoint: () => string;
  readonly installation: () => string;
  readonly home: string;
  readonly stop: () => Promise<void>;
  readonly start: (trouble?: Trouble) => Promise<void>;
};

type Fixtures = { readonly accounts: Seeds; readonly programs: ReadonlyArray<Program>; readonly chrome: boolean; readonly registry: boolean; readonly at: string | null; readonly shell: Shell; readonly device: Device; readonly engine: Engine; readonly assistant: Assistant; readonly startAssistant: typeof startAssistant };

export const test = base.extend<Fixtures, { script: string; sitePort: number }>({
  accounts: [{}, { option: true }],
  programs: [[], { option: true }],
  chrome: [false, { option: true }],
  registry: [false, { option: true }],
  at: [null, { option: true }],
  script: [async ({}, use) => use(await bundled(new URL("./page.ts", import.meta.url))), { scope: "worker" }],
  sitePort: [
    async ({}, use) => {
      const { origin, release } = await claimedPorts();
      await use(origin);
      await release();
    },
    { scope: "worker" },
  ],
  shell: async ({}, use) => {
    const shell = shellFor();
    await use(shell);
    shell.end();
  },
  device: async ({ programs }, use) => {
    const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-device-"));
    await use({ folder, programs });
    await rm(folder, { recursive: true, force: true });
  },
  engine: async ({ accounts, chrome, registry, at, shell, device, sitePort }, use) => {
    const started = startedOn(device, sitePort);
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-interface-"));
    const run = async (seeds: Seeds, trouble: Trouble | null = null) => {
      const engine = await started({ root, accounts: seeds, chrome, registry, trouble, at });
      shell.enter("running", engine.endpoint);
      return engine;
    };
    try {
      let running = await run(accounts);
      const ask: Engine["ask"] = (action, input) => askEngine(running.endpoint, action, input);
      const selectorOf: Engine["selectorOf"] = async (label) => {
        const { accounts } = await ask("account list", {});
        const held = accounts.find((account) => account.label === label);
        if (held === undefined) throw new Error(`The engine has no account ${label}.`);
        return held.selector;
      };
      await use({
        ask,
        selectorOf,
        sizeOf: async (label) => {
          const selector = await selectorOf(label);
          const { accounts } = await ask("storage show", {});
          const { apparent } = accounts.find((account) => account.selector === selector) ?? {};
          if (typeof apparent !== "number") throw new Error(`The engine reports no size for ${label}.`);
          return apparent;
        },
        hold: (kind) => running.hold(kind),
        signIn: (subject, account) => running.done({ do: "signIn", subject, ...(account === undefined ? {} : { account }) }),
        block: (account) => running.done({ do: "block", account }),
        unblock: (account) => running.done({ do: "unblock", account }),
        signsIn: (person) => running.done({ do: "person", person }),
        siteAsksToWait: (seconds) => running.done({ do: "askToWait", seconds }),
        signsOut: () => running.done({ do: "signOut" }),
        diskStandsStill: (from, seconds) => running.standStill(from, seconds),
        chromes: async () => Number(await running.done({ do: "countChromes" })),
        aMinuteLater: () => running.done({ do: "minuteLater" }),
        mend: () => running.done({ do: "mend" }),
        publish: () => running.done({ do: "publish" }),
        claimEntry: () => running.done({ do: "claimEntry" }),
        releaseEntry: () => running.done({ do: "releaseEntry" }),
        breakOffConnect: () => running.done({ do: "breakOffConnect" }),
        keep: (store) => moved(root, store, "", ".away", copyFileSync),
        lose: (store) => moved(root, store, "", ".away"),
        putBack: (store) => moved(root, store, ".away", ""),
        hadPrivateNetwork: () => writeFileSync(path.join(root, "registrations"), ""),
        endpoint: () => running.endpoint,
        installation: () => running.installation,
        home: path.join(device.folder, "home"),
        stop: async () => {
          await running.stop();
          shell.enter("stopped");
        },
        start: async (trouble) => {
          running = await run({}, trouble);
        },
      });
      await running.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  assistant: async ({ engine }, use) => {
    const assistant = await connectAssistant(engine.endpoint(), engine.installation());
    await use(assistant);
    await assistant.close();
  },
  startAssistant: async ({ engine: _running }, use) => {
    const started: Assistant[] = [];
    await use((command) => {
      const assistant = startAssistant(command);
      started.push(assistant);
      return assistant;
    });
    await Promise.all(started.map(({ close }) => close()));
  },
  page: async ({ page, script, shell, engine: _running }, use) => {
    const uncaught: string[] = [];
    page.on("pageerror", ({ message }) => uncaught.push(message));
    await shell.serve(page);
    await page.addInitScript({ content: script });
    await use(page);
    expect(uncaught, "errors that nothing in the page caught").toEqual([]);
  },
});

export const refusedAs = (kind: string) => ({ isError: true, _meta: { "ownmcp/error": { class: kind } } });

export const sizeText = (bytes: number) => `${Math.round(bytes / 1000)} KB`;

export { expect };
