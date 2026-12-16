import { mockIPC } from "@tauri-apps/api/mocks";
import type { Link } from "../src/lib/links.ts";
import type { EngineState } from "../src/lib/shell.ts";

type Listener = { readonly onmessage: (message: unknown) => void };

type Restart = { readonly episode: number; readonly settle: (accepted: boolean) => void };

export type MockedShell = {
  answering: boolean;
  holding: readonly string[];
  links: readonly Link[];
  readonly phase: (state: EngineState) => void;
  readonly listeners: () => number;
  readonly restarts: () => readonly number[];
  readonly answer: (index: number, accepted: boolean) => void;
  readonly held: () => number;
  readonly release: () => void;
};

declare global {
  interface Window {
    ownmcpShell: MockedShell;
  }
}

const isListener = (value: unknown): value is Listener => typeof value === "object" && value !== null && "onmessage" in value && typeof value.onmessage === "function";

const channelOf = (payload: unknown, key: string) => (typeof payload === "object" && payload !== null && key in payload ? Object.getOwnPropertyDescriptor(payload, key)?.value : undefined);

const listenerOf = (payload: unknown, key = "listener") => {
  const value: unknown = channelOf(payload, key);
  return isListener(value) ? value : undefined;
};

const episodeOf = (payload: unknown) => {
  const value: unknown = channelOf(payload, "episode");
  return typeof value === "number" ? value : -1;
};

const answers: Readonly<Record<string, unknown>> = {
  "settings show": { autostart: true },
  "status show": { version: "0.1.0" },
  "client list": { profiles: [{ id: "claude-desktop", label: "Claude Desktop", desktopControl: false }] },
  "client group": { id: "claude-desktop", label: "Claude Desktop", desktopControl: true },
};

const phases: Listener[] = [];
const held: Array<() => void> = [];
const restarts: Restart[] = [];
let engine: Listener | undefined;

const reply = (body: unknown) => {
  if (!(body instanceof Uint8Array) || engine === undefined) return;
  for (const line of new TextDecoder().decode(body).split("\n")) {
    if (line === "") continue;
    const request: unknown = JSON.parse(line);
    if (typeof request !== "object" || request === null || !("_tag" in request) || request._tag !== "Request" || !("id" in request) || !("tag" in request)) continue;
    const tag = String(request.tag);
    const value = answers[tag];
    if (value === undefined) continue;
    const send = () => engine?.onmessage(new TextEncoder().encode(`${JSON.stringify({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value } })}\n`).buffer);
    if (window.ownmcpShell.holding.includes(tag)) held.push(send);
    else send();
  }
};

window.ownmcpShell = {
  answering: false,
  holding: [],
  links: [],
  phase: (state) => {
    for (const listener of phases) listener.onmessage(state);
  },
  listeners: () => phases.length,
  restarts: () => restarts.map((restart) => restart.episode),
  answer: (index, accepted) => restarts[index]?.settle(accepted),
  held: () => held.length,
  release: () => {
    window.ownmcpShell.holding = [];
    for (const send of held.splice(0)) send();
  },
};

mockIPC((command, payload) => {
  switch (command) {
    case "links":
      listenerOf(payload)?.onmessage([1, window.ownmcpShell.links]);
      return null;
    case "phases": {
      const listener = listenerOf(payload);
      if (listener !== undefined) phases.push(listener);
      return phases.length;
    }
    case "restart":
      return new Promise((resolve, reject) => {
        restarts.push({ episode: episodeOf(payload), settle: (accepted) => (accepted ? resolve(null) : reject({ refused: "not_stopped" })) });
      });
    case "shown":
    case "links_applied":
    case "phases_close":
    case "rpc_close":
      return null;
    case "rpc_open":
      engine = window.ownmcpShell.answering ? listenerOf(payload, "incoming") : undefined;
      return engine === undefined ? Promise.reject("The engine is not ready.") : 1;
    case "rpc_send":
      reply(payload);
      return null;
    default:
      return Promise.reject(`The shell has no command ${command}.`);
  }
});
