import { mockIPC } from "@tauri-apps/api/mocks";

type Listener = { readonly onmessage: (message: unknown) => void };

const isListener = (value: unknown): value is Listener => typeof value === "object" && value !== null && "onmessage" in value && typeof value.onmessage === "function";

const listenerOf = (payload: unknown) => (typeof payload === "object" && payload !== null && "listener" in payload && isListener(payload.listener) ? payload.listener : undefined);

mockIPC((command, payload) => {
  switch (command) {
    case "links":
      listenerOf(payload)?.onmessage([1, []]);
      return null;
    case "phases":
      return 1;
    case "shown":
    case "links_applied":
    case "phases_close":
      return null;
    case "rpc_open":
      return Promise.reject("The engine is not ready.");
    default:
      return Promise.reject(`The shell has no command ${command}.`);
  }
});
