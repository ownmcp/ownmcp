const settle = 600;
const inputWindow = 5000;
const answerWithin = 10000;
const automation = /^(?:__pw|__playwright|\$?cdc_|\$wdc_|domAutomation|__webdriver|__driver|__selenium|__fxdriver|_selenium|_phantom|callPhantom|__nightmare)/i;
const inputEvents = ["pointerdown", "pointerup", "pointermove", "pointerenter", "pointerleave", "mousedown", "mouseup", "mousemove", "click", "keydown", "keyup", "keypress", "wheel", "scroll", "focus", "blur", "focusin", "focusout"];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const silent = async (what) => {
  await pause(answerWithin);
  throw new Error(`The ${what} sent no values within ${answerWithin} ms.`);
};

const answered = (what, start) => Promise.race([new Promise(start), silent(what)]);

const inWorker = () =>
  answered("dedicated worker", (resolve) => {
    new Worker("/worker.js").onmessage = ({ data }) => resolve(data);
  });

const inServiceWorker = async () => {
  await navigator.serviceWorker.register("/service-worker.js");
  const { active } = await navigator.serviceWorker.ready;
  return answered("service worker", (resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => resolve(data);
    active.postMessage("values", [channel.port2]);
  });
};

const inFrame = (origin) =>
  answered("cross-origin iframe", (resolve) => {
    addEventListener("message", (event) => event.origin === origin && resolve(event.data));
    const frame = document.createElement("iframe");
    frame.src = `${origin}/frame.html`;
    document.body.append(frame);
  });

const framesPerSecond = () =>
  new Promise((resolve) => {
    const times = [];
    let running = true;
    const count = (time) => {
      if (!running) return;
      times.push(time);
      requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
    setTimeout(() => {
      running = false;
      const intervals = times.slice(1).map((time, index) => time - times[index]);
      resolve(intervals.length === 0 ? 0 : Math.round(1000 / intervals.sort((left, right) => left - right)[Math.floor(intervals.length / 2)]));
    }, 1000);
  });

const timer = async () => {
  const samples = [];
  for (let index = 0; index < 10; index += 1) {
    const started = performance.now();
    await pause(100);
    samples.push(performance.now() - started);
  }
  return Math.min(...samples);
};

const webgl = () => {
  const context = document.createElement("canvas").getContext("webgl");
  const info = context?.getExtension("WEBGL_debug_renderer_info");
  return info ? { vendor: context.getParameter(info.UNMASKED_VENDOR_WEBGL), renderer: context.getParameter(info.UNMASKED_RENDERER_WEBGL) } : { vendor: null, renderer: null };
};

const described = (descriptor) =>
  descriptor ? { configurable: descriptor.configurable, enumerable: descriptor.enumerable, getter: descriptor.get ? Function.prototype.toString.call(descriptor.get) : null, setter: Boolean(descriptor.set) } : null;

const consoleRunsPageCode = () => {
  let ran = false;
  const original = Error.prepareStackTrace;
  Error.prepareStackTrace = () => {
    ran = true;
    return "";
  };
  console.log(new Error(""));
  Error.prepareStackTrace = original;
  return ran;
};

const headerLanguages = (header) => (header ?? "").split(",").map((entry) => entry.split(";")[0].trim());

const collect = async () => {
  const { acceptLanguage, frameOrigin } = await (await fetch("/navigation")).json();
  await pause(settle);
  const events = [];
  for (const target of [window, document]) for (const type of inputEvents) target.addEventListener(type, () => events.push(type), { capture: true, passive: true });
  const counted = pause(inputWindow);
  await fetch("/counting", { method: "POST" });
  const state = {
    "visibility state": document.visibilityState,
    focus: document.hasFocus(),
    "outer size": [outerWidth, outerHeight],
    "inner size": [innerWidth, innerHeight],
    "screen size": [screen.width, screen.height],
    "available screen size": [screen.availWidth, screen.availHeight],
    "device pixel ratio": devicePixelRatio,
    "an error logged at load runs Error.prepareStackTrace": loggedAtLoadRanPageCode,
    "console runs Error.prepareStackTrace": consoleRunsPageCode(),
    "history length": history.length,
    "do not track": navigator.doNotTrack,
  };
  const contexts = { page: await valuesHere(), "dedicated worker": await inWorker(), "service worker": await inServiceWorker(), "cross-origin iframe": await inFrame(frameOrigin) };
  const { vendor, renderer } = webgl();
  const measured = { "frames per second": await framesPerSecond(), "100 ms timer": await timer() };
  await counted;
  return {
    ...state,
    ...measured,
    ...Object.fromEntries(Object.entries(contexts).flatMap(([context, values]) => Object.entries(values).map(([name, value]) => [`${context} ${name}`, value]))),
    ...Object.fromEntries(Object.entries(contexts).map(([context, values]) => [`${context} user agent equals the page`, values["user agent"] === contexts.page["user agent"]])),
    "languages equal accept-language": JSON.stringify(headerLanguages(acceptLanguage)) === JSON.stringify(navigator.languages),
    "webdriver descriptor": described(Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")),
    "own webdriver descriptor": described(Object.getOwnPropertyDescriptor(navigator, "webdriver")),
    plugins: Array.from(navigator.plugins, ({ name }) => name),
    "window.chrome": window.chrome ? Object.getOwnPropertyNames(window.chrome).sort() : null,
    "WebGL vendor": vendor,
    "WebGL renderer": renderer,
    "automation globals": [...Object.getOwnPropertyNames(window), ...Object.getOwnPropertyNames(document)].filter((name) => automation.test(name)),
    "input events": events,
  };
};

addEventListener("load", async () => {
  await fetch("/go", { cache: "no-store" });
  const report = await collect().catch((error) => ({ failed: String(error) }));
  await fetch("/report", { method: "POST", body: JSON.stringify(report) });
});
