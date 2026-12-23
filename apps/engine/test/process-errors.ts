const lines: string[] = [];

const sources: Promise<string>[] = [];

const read = async (name: string, stderr: AsyncIterable<Uint8Array | string>) => {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stderr) {
    const part = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    text += part;
    lines.push(`${name}: ${part.trimEnd()}`);
  }
  return text;
};

export const hear = (name: string, stderr: AsyncIterable<Uint8Array | string>) => {
  const source = read(name, stderr);
  sources.push(source);
  return source;
};

export const heardSoFar = () => (lines.length === 0 ? "The processes wrote nothing to stderr." : lines.join("\n"));

export const heard = async () => {
  await Promise.race([Promise.allSettled(sources), Bun.sleep(500)]);
  return heardSoFar();
};

export const forget = () => {
  lines.length = 0;
  sources.length = 0;
};

export const within = <A>(promise: Promise<A>, ms = 30_000) =>
  Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]).catch(async (error: unknown) => {
    throw new Error(`${String(error)}\n${await heard()}`, { cause: error });
  });
