const turnsOf = async (work: () => Promise<unknown>) => {
  const started = performance.now();
  let [last, longest, isWorking] = [started, 0, true];
  const tick = () => {
    const now = performance.now();
    [last, longest] = [now, Math.max(longest, now - last)];
    if (isWorking) setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  isWorking = false;
  const ended = performance.now();
  return Math.max(longest, ended - last) / (ended - started);
};

export const longestTurn = async (work: () => Promise<unknown>, enough: number, attempts = 5) => {
  let least = 1;
  for (let attempt = 0; attempt < attempts && least >= enough; attempt += 1) least = Math.min(least, await turnsOf(work));
  return least;
};
