export type Keys = ReadonlyArray<readonly [after: string | (() => boolean), typed: string]>;

export const endsInput = process.platform === "win32" ? "\r\u001a\r" : "\n\u0004";

const shownWithin = 20_000;

const overWithin = 40_000;

export const inTerminal = async (command: ReadonlyArray<string>, keys: Keys, env: Readonly<Record<string, string | undefined>> = process.env) => {
  let screen = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([...command], { env, terminal: { cols: 250, rows: 50, data: (_, bytes) => void (screen += decoder.decode(bytes, { stream: true })) } });
  for (const [after, typed] of keys) {
    const due = typeof after === "string" ? () => screen.includes(after) : after;
    for (const end = performance.now() + shownWithin; !due() && performance.now() < end; ) await Bun.sleep(20);
    await Bun.sleep(150);
    child.terminal?.write(typed);
  }
  const late = setTimeout(() => child.kill(), overWithin);
  const exitCode = await child.exited;
  clearTimeout(late);
  for (let seen = -1; seen !== screen.length; ) {
    seen = screen.length;
    await Bun.sleep(100);
  }
  child.terminal?.close();
  return { screen, exitCode };
};
