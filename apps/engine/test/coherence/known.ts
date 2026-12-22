export type Known = { readonly id: string; readonly signals: ReadonlyArray<string> };

const automated: Known = { id: "K1", signals: ["L2 page webdriver", "L2 cross-origin iframe webdriver"] };

const consoleObserved: Known = { id: "K6", signals: ["L2 console runs Error.prepareStackTrace"] };

export const known: { readonly [system in NodeJS.Platform]?: ReadonlyArray<Known> } = {
  darwin: [
    automated,
    { id: "K2", signals: ["L2 inner size", "L2 outer size"] },
    { id: "K3", signals: ["L2 cross-origin iframe languages", "L2 dedicated worker languages", "L2 languages equal accept-language", "L2 page languages"] },
    { id: "K4", signals: ["L2 available screen size"] },
    { id: "K5", signals: ["L1 navigation: header sec-fetch-user"] },
    consoleObserved,
  ],
  linux: [automated, consoleObserved],
};

export const notShown: { readonly [system in NodeJS.Platform]?: ReadonlyArray<string> } = {
  darwin: [
    "The runner has a virtual display and a virtual GPU, so a real Mac's screen size, frame rate and WebGL renderer are not compared.",
    "Frames per second and the 100 ms timer are not compared on a hosted runner: runs of the same Chrome differ there by more than the tolerance of 2 frames per second and 5 ms.",
  ],
  linux: [
    "The reference and the read tab each run on a private Xvfb display of 1920 x 1080, so a real desktop's screen size, available size, pixel ratio and window size are not compared.",
    "Xvfb has no GPU, so a real desktop's WebGL vendor, WebGL renderer and frame rate are not compared.",
    "Neither browser runs under Wayland or a desktop's own window manager.",
  ],
};
