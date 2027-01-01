type Direct = Bun.DirectUnderlyingSource<Uint8Array>;

type Body = { waiting: number; written: number; isCut: boolean };

const isDirect = (source: unknown): source is Direct => typeof source === "object" && source !== null && "type" in source && source.type === "direct";

export const countingDirectWrites = () => {
  const native = globalThis.ReadableStream;
  const bodies: Array<Body> = [];
  const counted = (source: Direct): Direct => ({
    ...source,
    pull: (controller) => {
      const body: Body = { waiting: 0, written: 0, isCut: false };
      bodies.push(body);
      const pulled = source.pull({
        ...controller,
        write: async (piece) => {
          const length = piece instanceof Uint8Array ? piece.length : 0;
          body.waiting += length;
          body.written += length;
          const taken = await controller.write(piece);
          body.waiting -= length;
          return taken;
        },
        close: (error) => controller.close(error),
        end: () => controller.end(),
        flush: () => controller.flush(),
        start: () => controller.start(),
      });
      void Promise.resolve(pulled).catch(() => void (body.isCut = true));
      return pulled;
    },
  });
  globalThis.ReadableStream = new Proxy(native, { construct: (target, [source, ...rest], newTarget) => Reflect.construct(target, [isDirect(source) ? counted(source) : source, ...rest], newTarget) });
  const waits = () => bodies.some(({ waiting }) => waiting > 0);
  const mark = () => {
    const open = bodies.map((body) => ({ body, before: body.written, out: body.isCut ? 0 : body.waiting }));
    return () => open.reduce((sum, { body, before, out }) => sum + out + body.written - before, 0);
  };
  return { waits, mark, restore: () => void (globalThis.ReadableStream = native) };
};
