import type { Page } from "@playwright/test";
import { EventEmitter, once } from "node:events";
import type { EngineState } from "../../src/lib/shell.ts";
import { dial } from "./connections.ts";

type Connection = { readonly send: (bytes: Uint8Array) => void; readonly read: () => Promise<Uint8Array>; readonly close: () => void; readonly end: () => void };

const ended = new Uint8Array();

const connectionTo = async (endpoint: string): Promise<Connection> => {
  const socket = await dial(endpoint, "ownmcp rpc");
  const incoming: AsyncIterator<Buffer> = socket[Symbol.asyncIterator]();
  return {
    send: (bytes) => void socket.write(bytes),
    read: () =>
      incoming.next().then(
        ({ done, value }) => (done === true ? ended : new Uint8Array(value)),
        () => ended,
      ),
    close: () => void socket.end(),
    end: () => void socket.destroy(),
  };
};

export const shellFor = () => {
  const states: EngineState[] = [{ phase: "starting", since: Date.now(), episode: 0, version: "0.1.0" }];
  const changes = new EventEmitter();
  const connections = new Map<number, Connection>();
  let endpoint: string | undefined;
  let opened = 0;
  const commands = {
    engineState: async (after: number | null) => {
      const at = after === null ? states.length - 1 : after + 1;
      while (states.length <= at) await once(changes, "state");
      return { at, state: states[at] };
    },
    openEngine: async () => {
      if (endpoint === undefined) throw new Error("The engine is not ready.");
      const connection = await connectionTo(endpoint);
      opened += 1;
      connections.set(opened, connection);
      return opened;
    },
    sendToEngine: (id: number, bytes: Uint8Array) => connections.get(id)?.send(bytes),
    readFromEngine: (id: number) => connections.get(id)?.read() ?? ended,
    closeEngine: (id: number) => connections.get(id)?.close(),
  };
  return {
    commands,
    enter: (phase: string, at?: string) => {
      endpoint = at;
      states.push({ phase, since: Date.now(), episode: states.length, version: "0.1.0" });
      changes.emit("state");
    },
    serve: async (page: Page) => {
      for (const [name, command] of Object.entries(commands)) await page.exposeFunction(name, command);
    },
    end: () => {
      for (const connection of connections.values()) connection.end();
    },
  };
};

export type Shell = ReturnType<typeof shellFor>;
