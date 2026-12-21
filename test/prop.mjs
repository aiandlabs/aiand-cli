import { inspect } from "node:util";

const DEFAULT_SEED = 0x0a1a4605;

function runCount(options) {
  const fromEnvironment = process.env.PROP_RUNS;
  const runs = options.runs ?? fromEnvironment ?? 100;
  const valid =
    typeof runs === "number"
      ? Number.isSafeInteger(runs) && runs > 0
      : typeof runs === "string" &&
        /^[1-9][0-9]*$/.test(runs) &&
        Number.isSafeInteger(Number(runs));
  if (!valid)
    throw new TypeError("Property runs must be a positive integer (options.runs or PROP_RUNS).");
  return Number(runs);
}

function randomFor(seed, iteration) {
  let state = (seed + Math.imul(iteration + 1, 0x9e3779b9)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export async function forAll(makeCase, check, options = {}) {
  const runs = runCount(options);
  const seed = (options.seed ?? DEFAULT_SEED) >>> 0;
  if (!Number.isFinite(options.seed ?? DEFAULT_SEED)) {
    throw new TypeError("Property seed must be a finite number.");
  }

  for (let iteration = 0; iteration < runs; iteration++) {
    const testCase = await makeCase(randomFor(seed, iteration), iteration);
    try {
      await check(testCase);
    } catch (cause) {
      const generated = inspect(testCase, {
        breakLength: 100,
        colors: false,
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
      });
      const detail = cause instanceof Error ? cause.message : inspect(cause, { colors: false });
      throw new Error(
        `Property failed (seed=${seed}, iteration=${iteration}): ${detail}\nGenerated case:\n${generated}`,
        { cause },
      );
    }
  }
}
