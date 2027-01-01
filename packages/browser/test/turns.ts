import { spyOn } from "bun:test";

const noticed = 100;

export const smallPart = 0.15;

const rounds = 3;

const worked = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

export const workOf = async (work: () => Promise<unknown>) => {
  const taken: Array<number> = [];
  for (let round = 0; round < rounds; round += 1) {
    const before = worked();
    await work();
    taken.push(worked() - before);
  }
  return Math.min(...taken);
};

const turnsOf = async (work: () => Promise<unknown>) => {
  let [time, last, isWorking] = [0, worked(), true];
  const turns: Array<number> = [];
  const clock = spyOn(performance, "now").mockImplementation(() => (time += noticed));
  const ends = () => {
    const now = worked();
    turns.push(now - last);
    last = now;
  };
  const tick = () => {
    ends();
    if (isWorking) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    await work();
  } finally {
    isWorking = false;
    clock.mockRestore();
  }
  ends();
  return turns;
};

export const longestPart = async (work: () => Promise<unknown>) => {
  const parts: Array<number> = [];
  for (let round = 0; round < rounds; round += 1) {
    const turns = await turnsOf(work);
    parts.push(Math.max(...turns) / turns.reduce((sum, turn) => sum + turn, 0));
  }
  return Math.min(...parts);
};
