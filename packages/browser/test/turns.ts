const shortest = 4_000;

const worked = () => {
  const { user, system } = process.threadCpuUsage();
  return user + system;
};

export const longestTurn = async (work: () => Promise<unknown>) => {
  const turns: Array<number> = [];
  let [last, isWorking] = [worked(), true];
  const ends = () => {
    const now = worked();
    if (now - last >= shortest) turns.push(now - last);
    last = now;
  };
  const tick = () => {
    ends();
    if (isWorking) setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  isWorking = false;
  ends();
  return Math.max(0, ...turns) / turns.reduce((sum, turn) => sum + turn, 1);
};
