import { shown } from "$lib/shell.ts";

export type Report = Readonly<Record<string, unknown>>;

export type Checks = Readonly<Record<string, () => Promise<Report>>>;

export const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

export const until = async <A>(read: () => A | undefined | false | null, within = 10_000): Promise<A | undefined> => {
  const deadline = performance.now() + within;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false && value !== null) return value;
    if (performance.now() >= deadline) return undefined;
    await frame();
  }
};

export const report = (name: string, value: Report) => shown(`gate ${name} ${JSON.stringify(value)}`);

export const installHook = (checks: Checks, extra: Readonly<Record<string, unknown>> = {}) => {
  Object.assign(window, {
    __OWNMCP_GATE__: {
      ...extra,
      run: async (name: string) => {
        const check = checks[name];
        const value = check === undefined ? { error: `no check ${name}` } : await check().catch((error: unknown) => ({ error: String(error) }));
        await report(name, value);
        return value;
      },
    },
  });
};
