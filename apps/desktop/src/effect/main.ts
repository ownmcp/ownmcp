import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import "./app.css";
import { App } from "./App.ts";
import { installGate } from "./gate.ts";
import { forgetIntentsOnRevocation } from "./inbox/feed.ts";
import { AppRoute } from "./routes.ts";
import { schedulerLayer } from "./runtime.ts";
import { loadSaved } from "./saved.ts";

const scheme = window.matchMedia("(prefers-color-scheme: dark)");
const follow = () => document.documentElement.classList.toggle("dark", scheme.matches);
follow();
scheme.addEventListener("change", follow);

const saved = loadSaved();
if (window.location.pathname === "/") history.replaceState(null, "", saved.location);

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
  const props = Effect.map(Router.currentRoute(AppRoute), (route) => ({ route, sidebar: saved.sidebar, apps: saved.apps }));
  BrowserHost.mount(App, props, target).pipe(Layer.provide([BrowserRouter.layer({ routes: AppRoute, warnOnUnload: false, restore: false }), schedulerLayer]), Layer.launch, Effect.runFork);
}
