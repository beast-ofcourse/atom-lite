import { constants, type Method, methods } from "../runtime/native.js";
import { Obj, coerceToNumber } from "../runtime/objects.js";
import { withPrimitives } from "../runtime/callback.js";
import type { Interpreter } from "../runtime/interpreter.js";

const float64 = new DataView(new ArrayBuffer(8));

const roundHalfToEven = (value: bigint, shift: number): bigint => {
  const bits = BigInt(shift);
  const truncated = value >> bits;
  const remainder = value & ((1n << bits) - 1n);
  const halfway = 1n << (bits - 1n);
  return remainder > halfway ||
    (remainder === halfway && (truncated & 1n) === 1n)
    ? truncated + 1n
    : truncated;
};

// ES2025 Math.f16round: the nearest binary16 value, ties to even. Node 22 has no host implementation.
const roundToFloat16 = (value: number): number => {
  if (!Number.isFinite(value) || value === 0) return value;
  float64.setFloat64(0, value);
  const high = float64.getUint32(0);
  const low = float64.getUint32(4);
  const exponent = ((high >>> 20) & 0x7ff) - 1023;
  const sign = value < 0 ? -1 : 1;
  if (exponent > 15) return sign * Infinity;
  const significand =
    (1n << 52n) | (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  // binary16 has a 10-bit significand, and its subnormals are spaced 2^-24 apart.
  const quantum = Math.max(exponent - 10, -24);
  const rounded = roundHalfToEven(significand, quantum - exponent + 52);
  const magnitude = Number(rounded) * 2 ** quantum;
  return magnitude >= 65536 ? sign * Infinity : sign * magnitude;
};

export const mathGlobal = <R>(ctx: Interpreter<R>) => {
  const builtins = ctx.builtins;
  const math = new Obj(builtins.Object);
  // Convert only the arguments a method consumes; like JS, extras are ignored
  // (so built-ins work as callbacks receiving (element, index, array)).
  const unary = (name: string, op: (a: number) => number): Method => [
    name,
    1,
    (_, args) =>
      withPrimitives("number", [args[0]], ([a]) => op(coerceToNumber(a))),
  ];
  const binary = (
    name: string,
    op: (a: number, b: number) => number,
  ): Method => [
    name,
    2,
    (_, args) =>
      withPrimitives("number", [args[0], args[1]], ([a, b]) =>
        op(coerceToNumber(a), coerceToNumber(b)),
      ),
  ];
  const variadic = (
    name: string,
    op: (...values: Array<number>) => number,
  ): Method => [
    name,
    2,
    (_, args) =>
      withPrimitives("number", args, (values) =>
        op(...values.map(coerceToNumber)),
      ),
  ];
  constants(math, {
    PI: Math.PI,
    E: Math.E,
    LN2: Math.LN2,
    LN10: Math.LN10,
    LOG2E: Math.LOG2E,
    LOG10E: Math.LOG10E,
    SQRT2: Math.SQRT2,
    SQRT1_2: Math.SQRT1_2,
  });
  methods(builtins, math, [
    ["random", 0, () => Math.random()],
    variadic("max", Math.max),
    variadic("min", Math.min),
    variadic("hypot", Math.hypot),
    unary("abs", Math.abs),
    unary("acos", Math.acos),
    unary("acosh", Math.acosh),
    unary("asin", Math.asin),
    unary("asinh", Math.asinh),
    unary("atan", Math.atan),
    binary("atan2", Math.atan2),
    unary("atanh", Math.atanh),
    unary("floor", Math.floor),
    unary("ceil", Math.ceil),
    unary("round", Math.round),
    unary("trunc", Math.trunc),
    unary("sign", Math.sign),
    unary("sqrt", Math.sqrt),
    unary("cbrt", Math.cbrt),
    binary("pow", Math.pow),
    unary("cos", Math.cos),
    unary("cosh", Math.cosh),
    unary("sin", Math.sin),
    unary("sinh", Math.sinh),
    unary("tan", Math.tan),
    unary("tanh", Math.tanh),
    unary("log", Math.log),
    unary("log2", Math.log2),
    unary("log10", Math.log10),
    unary("log1p", Math.log1p),
    unary("exp", Math.exp),
    unary("expm1", Math.expm1),
    unary("f16round", roundToFloat16),
    unary("fround", Math.fround),
    unary("clz32", Math.clz32),
    binary("imul", Math.imul),
  ]);
  return math;
};
