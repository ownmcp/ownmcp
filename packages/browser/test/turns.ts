export const noticed = 100;

const worked = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

export const longestTurn = async (work: () => Promise<unknown>) => {
  let [last, longest, isWorking] = [worked(), 0, true];
  const ends = () => {
    const now = worked();
    longest = Math.max(longest, now - last);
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
  return longest;
};
