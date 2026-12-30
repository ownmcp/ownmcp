export const until = async <A>(what: string, read: () => A | undefined | Promise<A | undefined>, within = 20_000): Promise<A> => {
  const end = performance.now() + within;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (performance.now() > end) throw new Error(`There was no ${what} within ${within} ms.`);
    await Bun.sleep(25);
  }
};
