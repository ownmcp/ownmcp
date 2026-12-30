import { tmpdir } from "node:os";
import path from "node:path";

export const owned = async (args: ReadonlyArray<string>, directory = tmpdir()) => {
  const { launchInJob } = await import("../job.ts");
  const environment = Object.fromEntries(Object.entries({ ...process.env, JOB_MARKER: "handed over" }).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
  const member = launchInJob({ executable: process.execPath, args: [path.join(import.meta.dir, "job-member.ts"), ...args], environment, pipes: "standard", directory });
  let text = "";
  const line = async () => {
    for (;;) {
      const end = text.indexOf("\n");
      if (end !== -1) {
        const read = text.slice(0, end);
        text = text.slice(end + 1);
        return read;
      }
      const data = member.read();
      if (data === null) throw new Error(`the process closed its output after ${JSON.stringify(text)}`);
      if (data === undefined) await Bun.sleep(5);
      else text += Buffer.from(data).toString();
    }
  };
  const say = async (words: string) => {
    const writing = member.startWrite(Buffer.from(`${words}\n`));
    while (!writing.finished()) await Bun.sleep(5);
  };
  return { member, line, say, first: await line() };
};
