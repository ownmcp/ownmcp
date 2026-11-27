import { createSubscriber } from "svelte/reactivity";

const changed = "ownmcp:location";

const subscribe = createSubscriber((update) => {
  window.addEventListener("popstate", update);
  window.addEventListener(changed, update);
  return () => {
    window.removeEventListener("popstate", update);
    window.removeEventListener(changed, update);
  };
});

export const currentLocation = () => {
  subscribe();
  return `${window.location.pathname}${window.location.search}`;
};

export const go = (path: string, { replace = false } = {}) => {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  window.dispatchEvent(new Event(changed));
};
