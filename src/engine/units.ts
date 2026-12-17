export type PhysicalDimension =
  | 'CURRENT'
  | 'VOLTAGE'
  | 'TEMPERATURE'
  | 'PRESSURE'
  | 'TORQUE';

export type CanonicalUnit = 'mA' | 'mV' | 'centiC' | 'Pa' | 'mN·m';

export interface NormalizedQuantity {
  dimension: PhysicalDimension;
  value: number;
  canonicalUnit: CanonicalUnit;
  sourceValue: number;
  sourceUnit: string;
}

export class DimensionMismatchError extends Error {
  public readonly code = 'DIMENSION_MISMATCH' as const;
  public readonly reasonCode = 'DIMENSION_MISMATCH' as const;

  constructor(message: string) {
    super(message);
    this.name = 'DimensionMismatchError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const MAX_INPUT_LENGTH = 128;
const ABSOLUTE_ZERO_CENTI_C = -27315;
const ABSOLUTE_ZERO_CELSIUS = -273.15;
const PSI_TO_PA = 6894.757293168;

interface UnitConversionSpec {
  dimension: PhysicalDimension;
  canonicalUnit: CanonicalUnit;
  displayUnit: string;
  allowNegativeSource: boolean;
  toCanonical: (sourceValue: number) => number;
}

function roundDecimal4(num: number): number {
  const rounded = Math.round(num * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function celsiusToCentiChecked(celsius: number, sourceLabel: string): number {
  if (!Number.isFinite(celsius) || celsius < ABSOLUTE_ZERO_CELSIUS - 1e-9) {
    throw new DimensionMismatchError(
      `Temperature below absolute zero (-273.15 °C): ${sourceLabel}`
    );
  }
  const centi = Math.round(celsius * 100);
  if (centi < ABSOLUTE_ZERO_CENTI_C) {
    throw new DimensionMismatchError(
      `Temperature below absolute zero (-27315 centi-°C): ${sourceLabel}`
    );
  }
  return Object.is(centi, -0) ? 0 : centi;
}

const UNIT_SPECS: Readonly<Record<string, UnitConversionSpec>> = {
  // Current -> mA
  mA: {
    dimension: 'CURRENT',
    canonicalUnit: 'mA',
    displayUnit: 'mA',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v),
  },
  A: {
    dimension: 'CURRENT',
    canonicalUnit: 'mA',
    displayUnit: 'A',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000),
  },
  kA: {
    dimension: 'CURRENT',
    canonicalUnit: 'mA',
    displayUnit: 'kA',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000_000),
  },

  // Voltage -> mV
  mV: {
    dimension: 'VOLTAGE',
    canonicalUnit: 'mV',
    displayUnit: 'mV',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v),
  },
  V: {
    dimension: 'VOLTAGE',
    canonicalUnit: 'mV',
    displayUnit: 'V',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000),
  },
  kV: {
    dimension: 'VOLTAGE',
    canonicalUnit: 'mV',
    displayUnit: 'kV',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000_000),
  },

  // Temperature -> centi-Celsius
  C: {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°C',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(v, `${v} °C`),
  },
  '°C': {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°C',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(v, `${v} °C`),
  },
  degC: {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°C',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(v, `${v} °C`),
  },
  F: {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°F',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(((v - 32) * 5) / 9, `${v} °F`),
  },
  '°F': {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°F',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(((v - 32) * 5) / 9, `${v} °F`),
  },
  degF: {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: '°F',
    allowNegativeSource: true,
    toCanonical: (v) => celsiusToCentiChecked(((v - 32) * 5) / 9, `${v} °F`),
  },
  K: {
    dimension: 'TEMPERATURE',
    canonicalUnit: 'centiC',
    displayUnit: 'K',
    allowNegativeSource: false,
    toCanonical: (v) => celsiusToCentiChecked(v - 273.15, `${v} K`),
  },

  // Pressure -> Pa
  Pa: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'Pa',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v),
  },
  kPa: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'kPa',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000),
  },
  bar: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'bar',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 100_000),
  },
  BAR: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'bar',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 100_000),
  },
  psi: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'psi',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * PSI_TO_PA),
  },
  PSI: {
    dimension: 'PRESSURE',
    canonicalUnit: 'Pa',
    displayUnit: 'psi',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * PSI_TO_PA),
  },

  // Torque -> mN·m
  'mN·m': {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'mN·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v),
  },
  mNm: {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'mN·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v),
  },
  'N·m': {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'N·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000),
  },
  Nm: {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'N·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000),
  },
  'kN·m': {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'kN·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000_000),
  },
  kNm: {
    dimension: 'TORQUE',
    canonicalUnit: 'mN·m',
    displayUnit: 'kN·m',
    allowNegativeSource: false,
    toCanonical: (v) => roundDecimal4(v * 1_000_000),
  },
};

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function normalizeUnitToken(rawUnit: string): string {
  // Linear O(n) character pass normalizing torque dot variants without regexes
  let out = '';
  for (let i = 0; i < rawUnit.length; i++) {
    const ch = rawUnit[i];
    if (ch === '\u22c5' || ch === '*' || ch === '-') {
      out += '\u00b7';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Bounded O(n) linear character scanner (zero regular expressions -> zero ReDoS).
 */
function tokenizeQuantityString(raw: string): {
  numericLiteral: string;
  unitToken: string;
} {
  if (raw.length === 0 || raw.length > MAX_INPUT_LENGTH) {
    throw new DimensionMismatchError(
      `Invalid physical quantity input length (${raw.length})`
    );
  }

  let idx = 0;
  const len = raw.length;

  while (idx < len && isAsciiWhitespace(raw.charCodeAt(idx))) {
    idx++;
  }
  if (idx >= len) {
    throw new DimensionMismatchError('Empty physical quantity string');
  }

  const numStart = idx;
  const firstCode = raw.charCodeAt(idx);
  if (firstCode === 43 || firstCode === 45) {
    // '+' or '-'
    idx++;
  }

  let intDigits = 0;
  while (idx < len && isAsciiDigit(raw.charCodeAt(idx))) {
    intDigits++;
    idx++;
  }

  let fracDigits = 0;
  if (idx < len && raw.charCodeAt(idx) === 46) {
    // '.'
    idx++;
    while (idx < len && isAsciiDigit(raw.charCodeAt(idx))) {
      fracDigits++;
      idx++;
    }
  }

  if (intDigits === 0 && fracDigits === 0) {
    throw new DimensionMismatchError(
      `Missing finite numeric magnitude in "${raw}"`
    );
  }

  // Optional scientific exponent e.g. 1.5e3, only consumed if followed by [+-]?digits
  if (idx < len) {
    const expChar = raw.charCodeAt(idx);
    if (expChar === 101 || expChar === 69) {
      let probe = idx + 1;
      if (
        probe < len &&
        (raw.charCodeAt(probe) === 43 || raw.charCodeAt(probe) === 45)
      ) {
        probe++;
      }
      let expDigits = 0;
      while (probe < len && isAsciiDigit(raw.charCodeAt(probe))) {
        expDigits++;
        probe++;
      }
      if (expDigits > 0) {
        idx = probe;
      }
    }
  }

  const numericLiteral = raw.slice(numStart, idx);

  while (idx < len && isAsciiWhitespace(raw.charCodeAt(idx))) {
    idx++;
  }
  if (idx >= len) {
    throw new DimensionMismatchError(`Missing physical unit in "${raw}"`);
  }

  const unitStart = idx;
  while (idx < len && !isAsciiWhitespace(raw.charCodeAt(idx))) {
    idx++;
  }
  const unitToken = raw.slice(unitStart, idx);

  while (idx < len && isAsciiWhitespace(raw.charCodeAt(idx))) {
    idx++;
  }
  if (idx !== len) {
    throw new DimensionMismatchError(
      `Unexpected trailing tokens in physical quantity "${raw}"`
    );
  }

  return { numericLiteral, unitToken };
}

export function parsePhysicalQuantity(
  input: string | { value: number; unit: string },
  expectedDimension?: PhysicalDimension
): NormalizedQuantity {
  let sourceValue: number;
  let rawUnit: string;

  if (typeof input === 'string') {
    const { numericLiteral, unitToken } = tokenizeQuantityString(input);
    sourceValue = Number(numericLiteral);
    rawUnit = unitToken;
  } else if (
    typeof input === 'object' &&
    input !== null &&
    typeof input.value === 'number' &&
    typeof input.unit === 'string'
  ) {
    if (input.unit.length === 0 || input.unit.length > 32) {
      throw new DimensionMismatchError('Invalid physical unit string');
    }
    sourceValue = input.value;
    rawUnit = input.unit.trim();
  } else {
    throw new DimensionMismatchError('Malformed physical quantity input');
  }

  if (!Number.isFinite(sourceValue)) {
    throw new DimensionMismatchError(
      `Non-finite physical quantity magnitude: ${String(sourceValue)}`
    );
  }

  const normalizedUnitKey = normalizeUnitToken(rawUnit);
  const spec = Object.prototype.hasOwnProperty.call(UNIT_SPECS, normalizedUnitKey)
    ? UNIT_SPECS[normalizedUnitKey]
    : undefined;

  if (!spec) {
    throw new DimensionMismatchError(`Unsupported physical unit "${rawUnit}"`);
  }

  if (!spec.allowNegativeSource && sourceValue < 0) {
    throw new DimensionMismatchError(
      `Negative magnitude ${sourceValue} ${spec.displayUnit} is physically invalid for ${spec.dimension}`
    );
  }

  if (expectedDimension && spec.dimension !== expectedDimension) {
    throw new DimensionMismatchError(
      `Expected dimension ${expectedDimension} but received ${spec.dimension} (${rawUnit})`
    );
  }

  const canonicalValue = spec.toCanonical(sourceValue);
  if (!Number.isFinite(canonicalValue)) {
    throw new DimensionMismatchError(
      `Overflow converting ${sourceValue} ${spec.displayUnit} to ${spec.canonicalUnit}`
    );
  }

  return {
    dimension: spec.dimension,
    value: canonicalValue,
    canonicalUnit: spec.canonicalUnit,
    sourceValue: Object.is(sourceValue, -0) ? 0 : sourceValue,
    sourceUnit: spec.displayUnit,
  };
}

export function compareQuantities(
  left: NormalizedQuantity | string,
  right: NormalizedQuantity | string
): -1 | 0 | 1 {
  const a = typeof left === 'string' ? parsePhysicalQuantity(left) : left;
  const b = typeof right === 'string' ? parsePhysicalQuantity(right) : right;

  if (
    !a ||
    !b ||
    !Number.isFinite(a.value) ||
    !Number.isFinite(b.value)
  ) {
    throw new DimensionMismatchError('Cannot compare non-finite quantities');
  }

  if (a.dimension !== b.dimension || a.canonicalUnit !== b.canonicalUnit) {
    throw new DimensionMismatchError(
      `Cross-dimension comparison forbidden: ${a.dimension} (${a.canonicalUnit}) vs ${b.dimension} (${b.canonicalUnit})`
    );
  }

  if (a.value < b.value) return -1;
  if (a.value > b.value) return 1;
  return 0;
}

export function formatCanonical(quantity: NormalizedQuantity): string {
  if (!quantity || !Number.isFinite(quantity.value)) {
    throw new DimensionMismatchError('Cannot format non-finite quantity');
  }
  if (quantity.canonicalUnit === 'centiC') {
    return `${(quantity.value / 100).toFixed(2)} °C`;
  }
  return `${quantity.value} ${quantity.canonicalUnit}`;
}

export function maToAmps(ma: number): number {
  return roundDecimal4(ma / 1_000);
}

export function ampsToMa(amps: number): number {
  return roundDecimal4(amps * 1_000);
}

export function mvToKv(mv: number): number {
  return roundDecimal4(mv / 1_000_000);
}

export function kvToMv(kv: number): number {
  return roundDecimal4(kv * 1_000_000);
}

export function centiCToCelsius(centiC: number): number {
  return Math.round(centiC) / 100;
}

export function celsiusToCentiC(celsius: number): number {
  return celsiusToCentiChecked(celsius, `${celsius} °C`);
}
