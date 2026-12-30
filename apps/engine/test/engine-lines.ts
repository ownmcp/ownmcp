import { heard } from "./process-errors.ts";

export const lines = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffered += decoder.decode(value, { stream: true });
    }
  };
};

export const readyEndpoint = async (next: () => Promise<string | undefined>) => {
  let line = await next();
  while (line?.startsWith("{") === true) line = await next();
  if (line?.startsWith("ready ") === true) return line.slice("ready ".length);
  throw new Error(`${line === undefined ? "The engine ended before it was ready." : `The engine announced ${line}.`}\n${await heard()}`);
};
