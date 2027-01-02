import { endsBefore, scratch } from "./folder.ts";
import { notes, plans, type ReportingEngine, reportingEngine, type ReportingOptions, reportingPlace } from "./reporting.ts";
import type { Plan } from "./reporting-bridge.ts";
import { carrierWith } from "./saved.ts";

export const placeWith = async (plan?: Partial<Plan>) => {
  const root = scratch("reporting");
  await reportingPlace(root, plan);
  const engine = async (options?: ReportingOptions) => {
    const started = await reportingEngine(root, options);
    endsBefore(root, started.close);
    return started;
  };
  const during = async <A>(use: (engine: ReportingEngine) => Promise<A>, options?: ReportingOptions) => {
    const started = await engine(options);
    try {
      return await use(started);
    } finally {
      await started.close();
    }
  };
  return { root, engine, during, plan: (next: Partial<Plan>) => plans(root, next), notes: () => notes(root) };
};

export const refusals = {
  "the disk is full": { message: "database or disk is full", code: 13 },
  "the store is locked": { message: "database is locked", code: 5 },
};

export const refusingOnce = ({ message, code }: { readonly message: string; readonly code: number }) => {
  let isRefusing = false;
  const carrier = carrierWith((text, run) => {
    if (!isRefusing || text !== "COMMIT") return run();
    isRefusing = false;
    throw Object.assign(new Error(message), { code, extendedCode: code, errno: code, operation: "step" });
  });
  return { carrier, arm: () => void (isRefusing = true) };
};

export const endsOf = ({ logs }: ReportingEngine) => logs.filter((line) => line.includes(" ended: ")).map((line) => line.slice(line.indexOf("ended: ")));
