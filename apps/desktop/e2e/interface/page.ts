import type { Channel } from "@tauri-apps/api/core";
import { mockIPC } from "@tauri-apps/api/mocks";
import type { EngineState, Updates } from "../../src/lib/shell.ts";
import type { Shell } from "./shell.ts";

type Commands = Shell["commands"];

declare global {
  interface Window extends Commands {
    openLink: (link: string) => void;
  }
}

type Payload = { readonly id: number; readonly incoming: Channel<ArrayBuffer>; readonly listener: Channel<unknown> };

type Internals = { invoke: (command: string, payload: Payload | Uint8Array, options?: { readonly headers?: Readonly<Record<string, string>> }) => Promise<unknown> };

const following = new Set<number>();
let followed = 0;
let linked = 0;

const follow = async (id: number, listener: Payload["listener"]) => {
  for (let seen = await window.engineState(null); following.has(id); seen = await window.engineState(seen.at)) listener.onmessage(seen.state satisfies EngineState | undefined);
};

const pump = async (id: number, incoming: Payload["incoming"]) => {
  for (;;) {
    const bytes = await window.readFromEngine(id);
    incoming.onmessage(bytes.slice().buffer);
    if (bytes.byteLength === 0) return;
  }
};

const answer = async (command: string, { id, incoming, listener }: Payload) => {
  switch (command) {
    case "links":
      window.openLink = (link) => listener.onmessage([1, [[++linked, link]]]);
      listener.onmessage([1, []]);
      return null;
    case "phases":
      followed += 1;
      following.add(followed);
      void follow(followed, listener);
      return followed;
    case "phases_close":
      following.delete(id);
      return null;
    case "updates":
      listener.onmessage({ installed: "0.1.0", overdue: null, update: { kind: "none" } } satisfies Updates);
      return 1;
    case "updates_close":
      return null;
    case "device_name":
      return "MacBook Pro";
    case "shown":
    case "links_applied":
    case "engine_front":
      return null;
    case "claude_open":
    case "claude_show":
    case "place_open":
      return false;
    case "rpc_open": {
      const opened = await window.openEngine();
      void pump(opened, incoming);
      return opened;
    }
    case "rpc_close":
      return window.closeEngine(id);
    default:
      throw new Error(`The shell has no command ${command}.`);
  }
};

mockIPC(() => null);

const internals = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;

internals.invoke = async (command, payload, options) => (payload instanceof Uint8Array ? window.sendToEngine(Number(options?.headers?.["ownmcp-connection"]), payload) : answer(command, payload));
