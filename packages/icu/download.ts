import { createHash } from "node:crypto";

const patience = 120_000;

export const download = async (url: string, sha256: string, pauses: ReadonlyArray<number> = [1_000, 5_000, 15_000]): Promise<Uint8Array> => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(patience) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== sha256) throw new Error(`${url} answered ${response.status} with ${bytes.length} bytes and SHA-256 ${digest}, and the pin is ${sha256}`);
    return bytes;
  } catch (error) {
    const [pause, ...later] = pauses;
    if (pause === undefined) throw error;
    console.error(`${error instanceof Error ? error.message : String(error)}. The next try starts in ${pause / 1_000} seconds.`);
    await Bun.sleep(pause);
    return download(url, sha256, later);
  }
};
