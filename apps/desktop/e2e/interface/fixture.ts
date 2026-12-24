import type { ActionName, Input, Output } from "@ownmcp/actions/registry";
import { expect, test as base } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { bundled } from "../fixture.ts";
import { askEngine, type Assistant, connectAssistant } from "./connections.ts";
import { type Shell, shellFor } from "./shell.ts";
import type { Listening, Seeds, Start } from "./start.ts";

const entry = fileURLToPath(new URL("./engine.mts", import.meta.url));

const started = async (start: Start) => {
  const child = spawn("bun", [entry, JSON.stringify(start)], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const { value, done } = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
  if (done === true) throw new Error("The engine ended before it listened.");
  const { endpoint, installation }: Listening = JSON.parse(value);
  return {
    endpoint,
    installation,
    stop: async () => {
      child.stdin.end();
      await exited;
    },
  };
};

export type Engine = {
  readonly ask: <A extends ActionName>(action: A, input: Input<A>) => Promise<Output<A>>;
  readonly selectorOf: (label: string) => Promise<string>;
  readonly endpoint: () => string;
  readonly installation: () => string;
  readonly stop: () => Promise<void>;
  readonly start: () => Promise<void>;
};

type Fixtures = { readonly accounts: Seeds; readonly shell: Shell; readonly engine: Engine; readonly assistant: Assistant };

export const test = base.extend<Fixtures, { script: string }>({
  accounts: [{}, { option: true }],
  script: [async ({}, use) => use(await bundled(new URL("./page.ts", import.meta.url))), { scope: "worker" }],
  shell: async ({}, use) => {
    const shell = shellFor();
    await use(shell);
    shell.end();
  },
  engine: async ({ accounts, shell }, use) => {
    const root = await mkdtemp(path.join(tmpdir(), "ownmcp-interface-"));
    const run = async (seeds: Seeds) => {
      const engine = await started({ root, accounts: seeds });
      shell.enter("running", engine.endpoint);
      return engine;
    };
    try {
      let running = await run(accounts);
      const ask: Engine["ask"] = (action, input) => askEngine(running.endpoint, action, input);
      await use({
        ask,
        selectorOf: async (label) => {
          const { accounts } = await ask("account list", {});
          const held = accounts.find((account) => account.label === label);
          if (held === undefined) throw new Error(`The engine has no account ${label}.`);
          return held.selector;
        },
        endpoint: () => running.endpoint,
        installation: () => running.installation,
        stop: async () => {
          await running.stop();
          shell.enter("stopped");
        },
        start: async () => {
          running = await run({});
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
    assistant.close();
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

export { expect };
