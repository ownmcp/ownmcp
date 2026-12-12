import { at, render, themer } from "./render.ts";

const protocolVersion = "2026-01-26";
const initializeId = 1;
const applyTheme = themer(document.documentElement.style);
const fields = document.querySelectorAll<HTMLElement>("bdi[data-field]");
let initialized = false;

window.addEventListener("message", ({ source, data }: MessageEvent<unknown>) => {
  if (source !== window.parent || at(data, "jsonrpc") !== "2.0") return;
  if (!initialized && at(data, "id") === initializeId) {
    if (at(data, "result", "protocolVersion") !== protocolVersion) throw new Error(`The host answered ui/initialize with another protocol than ${protocolVersion}.`);
    applyTheme(at(data, "result", "hostContext", "styles", "variables"));
    initialized = true;
    window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
    return;
  }
  if (!initialized) return;
  const method = at(data, "method");
  if (method === "ui/notifications/tool-result") render(fields, at(data, "params"));
  const variables = at(data, "params", "styles", "variables");
  if (method === "ui/notifications/host-context-changed" && variables !== undefined) applyTheme(variables);
});

window.parent.postMessage(
  { jsonrpc: "2.0", id: initializeId, method: "ui/initialize", params: { protocolVersion, appInfo: { name: "OwnMCP view", version: "1" }, appCapabilities: {} } },
  "*",
);
