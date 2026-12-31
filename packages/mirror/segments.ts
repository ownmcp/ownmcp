export const structureRow = 10;

const cookieBytes = 4;

const numbersIn = (structure: Uint8Array) => {
  const numbers: Array<{ readonly value: number; readonly bytes: Uint8Array }> = [];
  for (let [from, at, value] = [cookieBytes, cookieBytes, 0]; at < structure.length; ) {
    const byte = structure[at++] ?? 0;
    value = value * 128 + (byte & 127);
    if (byte > 127) continue;
    numbers.push({ value, bytes: structure.subarray(from, at) });
    [from, value] = [at, 0];
  }
  return numbers;
};

export const segmentsIn = (structure: Uint8Array) => numbersIn(structure)[1]?.value ?? 0;

export const withoutUnfinishedMerges = (structure: Uint8Array) => {
  const numbers = numbersIn(structure);
  const kept = numbers.map(({ bytes }) => bytes);
  for (let level = 3; level < numbers.length; level += 2 + 3 * (numbers[level + 1]?.value ?? 0)) kept[level] = Uint8Array.of(0);
  return new Uint8Array(Buffer.concat([structure.subarray(0, cookieBytes), ...kept]));
};
