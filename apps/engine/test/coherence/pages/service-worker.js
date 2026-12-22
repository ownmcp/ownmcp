importScripts("/values.js");
addEventListener("install", () => skipWaiting());
addEventListener("activate", (event) => event.waitUntil(clients.claim()));
addEventListener("message", (event) => event.waitUntil(valuesHere().then((values) => event.ports[0].postMessage(values))));
