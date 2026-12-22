export const packageJobs = ["package macos-latest", "negative macos-latest", "update drill macos-latest"] as const;
export const untestedAfter = 3 * 60 * 60 * 1000;

type PackageJob = (typeof packageJobs)[number];
export type Job = { readonly name: string; readonly attempt: number; readonly started: number; readonly ended: number | null; readonly conclusion: string | null };
export type Run = { readonly url: string; readonly jobsOfEveryAttempt: readonly Job[] };
export type Commit = { readonly sha: string; readonly landed: number; readonly runs: readonly Run[] };
export type OldestFirst<T> = readonly T[];

type Failure = { readonly name: PackageJob; readonly run: Run };
type Finding = { readonly commit: Commit; readonly tested: string | undefined; readonly since: OldestFirst<Commit> };
export type State = { readonly name: "clear"; readonly tested: string | undefined } | ({ readonly name: "red"; readonly failures: readonly Failure[] } & Finding) | ({ readonly name: "untested" } & Finding);

const failed: ReadonlySet<string | null> = new Set(["failure", "timed_out"]);

const latest = ({ jobsOfEveryAttempt }: Run, name: PackageJob): Job | undefined =>
  jobsOfEveryAttempt.filter((job) => job.name === name).reduce<Job | undefined>((newest, job) => (newest === undefined || job.attempt > newest.attempt ? job : newest), undefined);

const passed = (run: Run): boolean => packageJobs.every((name) => latest(run, name)?.conclusion === "success");

const openFailures = ({ runs }: Commit): readonly Failure[] => {
  const passing = runs.filter(passed);
  return runs.flatMap((run) =>
    packageJobs.flatMap((name) =>
      run.jobsOfEveryAttempt
        .filter((job) => job.name === name && failed.has(job.conclusion) && !passing.some((pass) => (latest(pass, name)?.started ?? 0) > (job.ended ?? Infinity)))
        .map(() => ({ name, run })),
    ),
  );
};

export const decide = (commits: OldestFirst<Commit>, now: number): State => {
  const last = commits.findLastIndex(({ runs }) => runs.some(passed));
  const tested = commits[last]?.sha;
  for (const [index, commit] of commits.entries()) {
    if (index < last) continue;
    const failures = openFailures(commit);
    if (failures.length > 0) return { name: "red", commit, failures, tested, since: commits.slice(last + 1) };
  }
  const since = commits.slice(last + 1);
  const [oldest] = since;
  return oldest !== undefined && now - oldest.landed > untestedAfter ? { name: "untested", commit: oldest, tested, since } : { name: "clear", tested };
};
