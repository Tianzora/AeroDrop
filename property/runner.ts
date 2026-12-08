import test from 'node:test';

// 极小的种子化属性测试运行器：不引入新依赖，失败时给出 seed 与收缩后的反例。
// 随机数走 mulberry32；同一个 seed 在任何机器上重放出同一串用例。

export type Rng = { next: () => number };

export type Gen<T> = {
  generate: (rng: Rng) => T;
  shrink: (value: T) => T[];
};

const normalizeSeed = (seed: number): number => (seed >>> 0) || 0x9e3779b9;

export const createRng = (seed: number): Rng => {
  let state = normalizeSeed(seed);
  return {
    next: () => {
      state = (state + 0x6d2b79f5) | 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
    },
  };
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const readEnvInt = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(parsed) ? clamp(parsed, min, max) : fallback;
};

/** 默认 300 次/属性，环境变量可调，夹在 1..10000。 */
export const propertyRuns = (): number => readEnvInt('PROPERTY_RUNS', 300, 1, 10_000);
export const propertySeed = (): number => readEnvInt('PROPERTY_SEED', 1, 0, 0xffffffff);

const uniqueSorted = (values: number[], min: number, max: number, below: number): number[] => {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const value of values) {
    const bounded = clamp(Math.trunc(value), min, max);
    if (bounded < below && !seen.has(bounded)) {
      seen.add(bounded);
      out.push(bounded);
    }
  }
  return out.sort((left, right) => left - right);
};

export const int = (min: number, max: number): Gen<number> => ({
  generate: (rng) => min + Math.floor(rng.next() * (max - min + 1)),
  shrink: (value) =>
    uniqueSorted([min, 0, value < 0 ? Math.ceil(value / 2) : Math.floor(value / 2), value - 1], min, max, value),
});

export const constant = <T>(value: T): Gen<T> => ({ generate: () => value, shrink: () => [] });

export const byte = (): Gen<number> => int(0, 255);

/** 生成任意长度的字节数组。 */
export const bytes = (maxLength: number): Gen<number[]> =>
  array(byte(), 0, maxLength);

const INTERESTING_CODEPOINTS = [
  0x30, 0x31, 0x39, 0x41, 0x5a, 0x61, 0x7a, 0x20, 0x22, 0x5c, 0x0a, 0x09,
  0x4e2d, 0x6587, 0x1f600, 0x1f680, 0xfffd,
];

const randomCodepoint = (rng: Rng): number => {
  // 避开代理区，保证 String.fromCodePoint 永远得到合法标量。
  const value = Math.floor(rng.next() * 0x10ffff);
  return value >= 0xd800 && value <= 0xdfff ? value - 0x800 : value;
};

export const char = (alphabet?: string): Gen<string> => ({
  generate: (rng) => {
    if (alphabet && alphabet.length > 0) {
      return alphabet[Math.floor(rng.next() * alphabet.length)]!;
    }
    if (rng.next() < 0.5) {
      return String.fromCodePoint(INTERESTING_CODEPOINTS[Math.floor(rng.next() * INTERESTING_CODEPOINTS.length)]!);
    }
    return String.fromCodePoint(randomCodepoint(rng));
  },
  shrink: (value) => {
    if (alphabet && alphabet.length > 0) {
      return value === alphabet[0] ? [] : [alphabet[0]!];
    }
    return value === 'a' ? [] : ['a'];
  },
});

/** 生成字符串；给了 alphabet 就只从其中取字符。 */
export const string = (maxLength: number, alphabet?: string): Gen<string> =>
  map(array(char(alphabet), 0, maxLength), (chars) => chars.join(''));

export const digits = (minLength: number, maxLength: number): Gen<string> =>
  map(array(char('0123456789'), minLength, maxLength), (chars) => chars.join(''));

export const array = <T>(element: Gen<T>, minLength: number, maxLength: number): Gen<T[]> => ({
  generate: (rng) => {
    const length = minLength + Math.floor(rng.next() * (maxLength - minLength + 1));
    const out: T[] = [];
    for (let index = 0; index < length; index += 1) out.push(element.generate(rng));
    return out;
  },
  shrink: (value) => {
    if (value.length <= minLength) return [];
    const candidates: T[][] = [];
    const floor = Math.floor(value.length / 2);
    if (floor >= minLength) candidates.push(value.slice(0, floor));
    if (value.length - 1 >= minLength) {
      for (let index = 0; index < value.length; index += 1) {
        candidates.push([...value.slice(0, index), ...value.slice(index + 1)]);
      }
    }
    for (let index = 0; index < value.length; index += 1) {
      for (const shrunk of element.shrink(value[index]!)) {
        const copy = value.slice();
        copy[index] = shrunk;
        candidates.push(copy);
      }
    }
    return candidates;
  },
});

export const map = <A, B>(source: Gen<A>, transform: (value: A) => B): Gen<B> => ({
  generate: (rng) => transform(source.generate(rng)),
  shrink: (value) => {
    const out: B[] = [];
    for (const candidate of source.shrink(value as unknown as A)) out.push(transform(candidate));
    return out;
  },
});

export const oneOf = <T>(...options: Gen<T>[]): Gen<T> => ({
  generate: (rng) => options[Math.floor(rng.next() * options.length)]!.generate(rng),
  shrink: (value) => {
    const out: T[] = [];
    for (const option of options) out.push(...option.shrink(value));
    return out;
  },
});

type Shape = Record<string, Gen<any>>;
type Generated<S extends Shape> = { [K in keyof S]: S[K] extends Gen<infer V> ? V : never };

export const record = <S extends Shape>(shape: S): Gen<Generated<S>> => ({
  generate: (rng) => {
    const out: Record<string, unknown> = {};
    for (const [key, gen] of Object.entries(shape)) out[key] = gen.generate(rng);
    return out as Generated<S>;
  },
  shrink: (value) => {
    const out: Generated<S>[] = [];
    for (const [key, gen] of Object.entries(shape)) {
      for (const candidate of gen.shrink((value as Record<string, unknown>)[key])) {
        out.push({ ...value, [key]: candidate });
      }
    }
    return out;
  },
});

export const shuffle = <T>(rng: Rng, values: readonly T[]): T[] => {
  const out = values.slice();
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng.next() * (index + 1));
    [out[index], out[swap]] = [out[swap]!, out[index]!];
  }
  return out;
};

const describe = (value: unknown): string => {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  } catch {
    return String(value);
  }
};

const MAX_SHRINK_STEPS = 500;

export const forAll = <T>(
  name: string,
  gen: Gen<T>,
  check: (value: T) => void | Promise<void>,
  options: { runs?: number } = {},
): void => {
  test(name, async (t) => {
    const runs = options.runs ?? propertyRuns();
    const seed = propertySeed();
    t.diagnostic(`seed=${seed} runs=${runs}`);
    const rng = createRng(seed);

    for (let caseIndex = 0; caseIndex < runs; caseIndex += 1) {
      const value = gen.generate(rng);
      try {
        await check(value);
      } catch (error) {
        let minimal = value;
        let minimalError: unknown = error;
        for (let step = 0; step < MAX_SHRINK_STEPS; step += 1) {
          let next: T | undefined;
          let nextError: unknown;
          for (const candidate of gen.shrink(minimal)) {
            try {
              await check(candidate);
            } catch (candidateError) {
              next = candidate;
              nextError = candidateError;
              break;
            }
          }
          if (next === undefined) break;
          minimal = next;
          minimalError = nextError;
        }

        const reason = minimalError instanceof Error ? minimalError.message : String(minimalError);
        throw new Error(
          `property failed: ${name}\n`
            + `seed=${seed} case=${caseIndex} runs=${runs}\n`
            + `minimal input: ${describe(minimal)}\n`
            + `assertion: ${reason}`,
        );
      }
    }
  });
};
