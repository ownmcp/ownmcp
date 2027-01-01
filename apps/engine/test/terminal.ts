export type Keys = ReadonlyArray<readonly [after: string, typed: string]>;

export const endsInput = process.platform === "win32" ? "\r\u001a\r" : "\n\u0004";

const shownWithin = 20_000;

export const inTerminal = async (command: ReadonlyArray<string>, keys: Keys, env: Readonly<Record<string, string | undefined>> = process.env) => {
  let screen = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([...command], { env, terminal: { cols: 250, rows: 50, data: (_, bytes) => void (screen += decoder.decode(bytes, { stream: true })) } });
  for (const [after, typed] of keys) {
    for (const end = performance.now() + shownWithin; !screen.includes(after) && performance.now() < end; ) await Bun.sleep(20);
    await Bun.sleep(150);
    child.terminal?.write(typed);
  }
  const exitCode = await child.exited;
  for (let seen = -1; seen !== screen.length; ) {
    seen = screen.length;
    await Bun.sleep(100);
  }
  child.terminal?.close();
  return { screen, exitCode };
};
