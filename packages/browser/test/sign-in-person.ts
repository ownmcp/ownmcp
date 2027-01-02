import { Effect, Schema } from "effect";
import type { Generation } from "../supervisor.ts";
import { menuOf } from "./shown-menu.ts";

const Attached = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }));

const Evaluated = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }), exceptionDetails: Schema.optionalKey(Schema.Struct({ text: Schema.String })) }));

const Targets = Schema.decodeUnknownSync(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, title: Schema.String })) }));

const Bounds = Schema.decodeUnknownSync(Schema.Struct({ windowId: Schema.Number, bounds: Schema.Struct({ windowState: Schema.optionalKey(Schema.String), left: Schema.optionalKey(Schema.Number), top: Schema.optionalKey(Schema.Number), width: Schema.optionalKey(Schema.Number), height: Schema.optionalKey(Schema.Number) }) }));

const link = { x: 200, y: 200 };

export type Click = { readonly button?: "left" | "middle" | "right"; readonly with?: "control" | "shift" };

const modifierOf = ({ with: held }: Click) => (held === "shift" ? 8 : held === undefined ? 0 : process.platform === "darwin" ? 4 : 2);

const menuEntries = { tab: { letter: "t", title: "Open Link in New Tab" }, incognito: { letter: "g", title: "Open Link in Incognito" } } as const;

const menuCommand = ({ letter, title }: (typeof menuEntries)[keyof typeof menuEntries]) => {
  if (process.platform === "win32") return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("${letter}")`];
  if (process.platform === "darwin") return ["osascript", "-e", `tell application "System Events"`, "-e", `keystroke "${title}"`, "-e", "delay 0.5", "-e", "key code 36", "-e", "end tell"];
  return ["xdotool", "key", letter];
};

const white = 0xffffff;

const reachesOpen = { once: ["Tab"], always: ["shift+Tab", "space", "Tab", "Tab"] } as const;

const betweenPressesMs = 1_000;

const keys = async (...pressed: ReadonlyArray<string>) => {
  const child = Bun.spawn(["xdotool", "key", "--delay", "300", ...pressed], { stdin: "ignore", stdout: "ignore", stderr: "inherit", timeout: 20_000 });
  if ((await child.exited) !== 0) throw new Error(`the keys ${pressed.join(", ")} were not pressed`);
};

export const personAt = (chrome: Generation) => {
  const call = (method: string, params: object = {}, sessionId?: string) => Effect.runPromise(chrome.call(method, params, sessionId)).catch((error: unknown) => Promise.reject(new Error(`${method}: ${String(error)}`)));

  const pages = async () => Targets(await call("Target.getTargets")).targetInfos.filter(({ type }) => type === "page");

  const page = async (title: string) => {
    for (const deadline = Date.now() + 30_000; ; await Bun.sleep(100)) {
      const found = (await pages()).find((one) => one.title === title);
      if (found === undefined) {
        if (Date.now() < deadline) continue;
        throw new Error(`the page "${title}" never came, open are: ${(await pages()).map((one) => one.title).join(", ")}`);
      }
      const { sessionId } = Attached(await call("Target.attachToTarget", { targetId: found.targetId, flatten: true }));
      await call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
      const evaluate = async (expression: string) => {
        const { result, exceptionDetails } = Evaluated(await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId));
        if (exceptionDetails !== undefined) throw new Error(`${expression}: ${exceptionDetails.text}`);
        return result.value;
      };
      const mouse = async (click: Click = {}) => {
        await evaluate("new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(() => drawn(true))))");
        const { button = "left" } = click;
        for (const type of ["mousePressed", "mouseReleased"]) await call("Input.dispatchMouseEvent", { type, ...link, button, modifiers: modifierOf(click), clickCount: 1 }, sessionId);
      };
      const browserWindow = async () => Bounds(await call("Browser.getWindowForTarget", { targetId: found.targetId }));
      while ((await evaluate("document.readyState")) !== "complete") await Bun.sleep(50);
      return {
        evaluate,
        mouse,
        types: async (field: string, value: string) => {
          await evaluate(`document.getElementById("${field}").value = ""; document.getElementById("${field}").focus()`);
          await call("Input.insertText", { text: value }, sessionId);
        },
        minimizes: async () => call("Browser.setWindowBounds", { windowId: (await browserWindow()).windowId, bounds: { windowState: "minimized" } }),
        isIn: async (state: string) => {
          for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(100)) if ((await browserWindow()).bounds.windowState === state) return true;
          return false;
        },
        sends: () => evaluate(`document.getElementById("form").submit()`),
        opensTheProgram: async (address: string, how: keyof typeof reachesOpen) => {
          const { left = 0, top = 0, width = 0, height = 0 } = (await browserWindow()).bounds;
          const { colourAt } = await import("./user-windows-linux.ts");
          const asks = () => colourAt(left + Math.round(width / 2), top + height - 100) !== white;
          const within = async (ms: number, expected: boolean) => {
            for (const deadline = Date.now() + ms; asks() !== expected; await Bun.sleep(50)) if (Date.now() > deadline) return false;
            return true;
          };
          if (!(await within(30_000, false))) throw new Error("the page was never drawn");
          await evaluate(`location.href = ${JSON.stringify(address)}`);
          if (!(await within(30_000, true))) throw new Error("Chrome never asked about the program");
          await keys(...reachesOpen[how]);
          const deadline = Date.now() + 30_000;
          do {
            if (Date.now() > deadline) throw new Error("Chrome never took the answer about the program");
            await keys("space");
          } while (!(await within(betweenPressesMs, false)));
        },
        chooses: async (entry: keyof typeof menuEntries) => {
          await call("Page.bringToFront", {}, sessionId);
          const opened = await menuOf(chrome.pid);
          const clicked = mouse({ button: "right" });
          await opened();
          const child = Bun.spawn(menuCommand(menuEntries[entry]), { stdin: "ignore", stdout: "ignore", stderr: "inherit", timeout: 20_000 });
          if ((await child.exited) !== 0) throw new Error(`the menu entry ${entry} was not chosen`);
          await clicked;
        },
      };
    }
  };

  return {
    page,
    titles: async () => (await pages()).map(({ title }) => title),
    opens: (url: string) => call("Target.createTarget", { url }),
    leaves: async () => {
      for (const { targetId } of Targets(await call("Target.getTargets")).targetInfos.filter(({ type }) => type === "page")) await call("Target.closeTarget", { targetId });
    },
    quits: () => call("Browser.close"),
  };
};

export type Person = ReturnType<typeof personAt>;
