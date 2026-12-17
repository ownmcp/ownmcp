import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import "./app.css";
import { App, sidebarWidth } from "./App.ts";
import { installGate } from "#gate";
import { forgetIntentsOnRevocation } from "./inbox/feed.ts";
import { AppRoute } from "./routes.ts";
import { schedulerLayer } from "./runtime.ts";
import { loadSaved } from "./saved.ts";

const scheme = window.matchMedia("(prefers-color-scheme: dark)");
const follow = () => document.documentElement.classList.toggle("dark", scheme.matches);
follow();
scheme.addEventListener("change", follow);

const saved = loadSaved();

installGate();
forgetIntentsOnRevocation();

const pushState = history.pushState.bind(history);
history.pushState = (...write) => {
  try {
    pushState(...write);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
  }
};

const target = document.getElementById("app");
if (target !== null) {
  const props = Effect.map(Effect.all([Router.currentRoute(AppRoute), Router.Router]), ([route, router]) => ({ route, location: router.location().url, sidebar: saved.sidebar, apps: saved.apps, width: saved.width ?? sidebarWidth.initial }));
  BrowserHost.mount(App, props, target).pipe(Layer.provide([BrowserRouter.layer({ routes: AppRoute, warnOnUnload: false, restore: false }), schedulerLayer]), Layer.launch, Effect.runFork);
}
