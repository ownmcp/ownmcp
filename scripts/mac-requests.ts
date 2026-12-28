import { field, isObject } from "./github.ts";

const macRequests: readonly string[] = ["platform", "platform 2", "platform 3"].map((call) => `${call} / platform macos-latest`);
const leaveStep = "Leave the test to the first Mac";

const isRequest = (job: unknown): boolean => macRequests.includes(String(field(job, "name")));

const neverStarted = (job: unknown, steps: readonly unknown[]): boolean => field(job, "conclusion") === "cancelled" && steps.length === 0;

const leftTheTest = (job: unknown, steps: readonly unknown[]): boolean => {
  const left = steps.findIndex((step) => field(step, "name") === leaveStep);
  return (
    field(job, "conclusion") === "failure" &&
    left >= 0 &&
    steps.every((step, index) => {
      const [name, conclusion] = [field(step, "name"), field(step, "conclusion")];
      if (index === left) return conclusion === "failure";
      return index < left ? name === "Set up job" && conclusion === "success" : conclusion === "skipped" || name === "Complete job";
    })
  );
};

const copiedFromEarlierAttempt = (job: unknown, steps: readonly unknown[]): boolean => neverStarted(job, steps) && Date.parse(String(field(job, "completed_at"))) < Date.parse(String(field(job, "started_at")));

export const withoutSurplus = (jobs: readonly unknown[]): readonly unknown[] =>
  jobs.filter((job) => {
    const steps = field(job, "steps");
    return !(isRequest(job) && Array.isArray(steps) && (leftTheTest(job, steps) || copiedFromEarlierAttempt(job, steps)));
  });

const tested = (job: unknown): boolean => {
  const steps = field(job, "steps");
  return !Array.isArray(steps) || !(neverStarted(job, steps) || leftTheTest(job, steps));
};

export const testedOnce = (jobs: readonly unknown[]): readonly unknown[] => {
  const requests = jobs.filter(isRequest);
  if (requests.length < 2 || new Set(requests.map((job) => field(job, "name"))).size < requests.length) return jobs;
  const results = requests.filter(tested);
  const result = results.find((job) => field(job, "conclusion") !== "success") ?? results[0];
  return [...jobs.filter((job) => !isRequest(job)), ...(isObject(result) ? [{ ...result, name: macRequests[0] }] : [])];
};

export const stillWanted = (lost: readonly unknown[], jobs: readonly unknown[]): readonly unknown[] => (jobs.some((job) => isRequest(job) && field(job, "conclusion") === "success") ? lost.filter((job) => !isRequest(job)) : lost);
