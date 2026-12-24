import { at, isFields, luminanceIn, render, schemeOf, sizer, textWithoutCard, themer } from "./render.ts";
import { foreground } from "./tokens.ts";

const protocolVersion = "2026-01-26";
const initializeId = 1;
const setVariables = themer(document.documentElement.style);
const fields = document.querySelectorAll<HTMLElement>("bdi[data-field]");
const card = [...document.body.childNodes];
const notice = document.createElement("p");
notice.dir = "auto";
Object.assign(notice.style, {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  fontFamily: "var(--font-sans)",
  color: "var(--color-text-primary)",
  background: "var(--color-background-primary)",
});
let context: { readonly theme?: unknown; readonly styles?: unknown } = {};
let initialized = false;
let changed = false;
let afterResize = false;

const contentChanged = () => {
  changed = true;
};

const luminanceOf = (color: unknown) => {
  const probe = document.createElement("i");
  for (const [name, value] of [["display", "none"], ["color-scheme", "light dark"], ["background-color", `color-mix(in xyz-d65, ${color}, ${color})`]] as const) probe.style.setProperty(name, value, "important");
  document.documentElement.append(probe);
  const luminance = luminanceIn(getComputedStyle(probe).backgroundColor);
  probe.remove();
  return luminance;
};

const setScheme = () => {
  const [background, light, dark] = [at(context, "styles", "variables", "--color-background-primary"), foreground.light, foreground.dark].map(luminanceOf);
  const scheme = schemeOf(context.theme, background, { light: light ?? 0, dark: dark ?? 1 });
  document.documentElement.style.setProperty("--ownmcp-theme", scheme ?? "");
};

const applyContext = (change: unknown) => {
  const { styles } = context;
  if (isFields(change)) context = { ...context, ...change };
  if (context.styles !== styles) {
    setVariables(at(context, "styles", "variables"));
    contentChanged();
  }
  setScheme();
};

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", setScheme);

const post = (message: object) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");

const show = (result: unknown) => {
  const text = textWithoutCard(result);
  if (text === undefined) render(fields, result);
  else notice.textContent = text;
  if (notice.isConnected === (text === undefined)) document.body.replaceChildren(...(text === undefined ? card : [notice]));
  contentChanged();
};

const reportSize = sizer((params) => post({ method: "ui/notifications/size-changed", params }));

document.addEventListener("load", contentChanged, true);

window.addEventListener("resize", () => {
  afterResize = true;
  requestAnimationFrame(() => requestAnimationFrame(() => (afterResize = false)));
});

const resized = new ResizeObserver(() => {
  reportSize({ width: window.innerWidth, height: document.documentElement.getBoundingClientRect().height }, afterResize && !changed);
  changed = false;
});

window.addEventListener("message", ({ source, data }: MessageEvent<unknown>) => {
  if (source !== window.parent || at(data, "jsonrpc") !== "2.0") return;
  if (!initialized && at(data, "id") === initializeId) {
    if (at(data, "result", "protocolVersion") !== protocolVersion) throw new Error(`The host answered ui/initialize with another protocol than ${protocolVersion}.`);
    applyContext(at(data, "result", "hostContext"));
    initialized = true;
    post({ method: "ui/notifications/initialized" });
    resized.observe(document.documentElement);
    return;
  }
  if (!initialized) return;
  const method = at(data, "method");
  if (method === "ui/notifications/tool-result") show(at(data, "params"));
  if (method === "ui/resource-teardown") post({ id: at(data, "id"), result: {} });
  if (method === "ui/notifications/host-context-changed") applyContext(at(data, "params"));
});

post({ id: initializeId, method: "ui/initialize", params: { protocolVersion, appInfo: { name: "OwnMCP view", version: "1" }, appCapabilities: {} } });
