import { describe, expect, it } from 'vitest';
import {
  ampsToMa,
  celsiusToCentiC,
  centiCToCelsius,
  compareQuantities,
  DimensionMismatchError,
  formatCanonical,
  kvToMv,
  maToAmps,
  mvToKv,
  parsePhysicalQuantity,
} from '../src/engine/units';

describe('Physical Unit Normalizer (src/engine/units.ts)', () => {
  it('normalizes current units (mA, A, kA) to canonical mA', () => {
    const qMa = parsePhysicalQuantity('450 mA');
    const qA = parsePhysicalQuantity('280.0 A');
    const qKa = parsePhysicalQuantity('0.28 kA');

    expect(qMa.dimension).toBe('CURRENT');
    expect(qMa.value).toBe(450);
    expect(qMa.canonicalUnit).toBe('mA');
    expect(qA.value).toBe(280_000);
    expect(qKa.value).toBe(280_000);
  });

  it('parses compact no-space current literals and leading decimal literals', () => {
    const qCompact = parsePhysicalQuantity('250A', 'CURRENT');
    const qLeadingDot = parsePhysicalQuantity('.5 kA', 'CURRENT');

    expect(qCompact.value).toBe(250_000);
    expect(qLeadingDot.value).toBe(500_000);
  });

  it('normalizes voltage units (mV, V, kV) to canonical mV', () => {
    const qMv = parsePhysicalQuantity('750 mV');
    const qV = parsePhysicalQuantity('480 V');
    const qKv = parsePhysicalQuantity('22.0 kV');

    expect(qMv.dimension).toBe('VOLTAGE');
    expect(qMv.value).toBe(750);
    expect(qV.value).toBe(480_000);
    expect(qKv.value).toBe(22_000_000);
    expect(qKv.canonicalUnit).toBe('mV');
  });

  it('normalizes Celsius temperatures including 0.00 °C and sub-zero -25.0 °C to centi-Celsius', () => {
    const qZero = parsePhysicalQuantity('0.00 °C');
    const qSubZero = parsePhysicalQuantity('-25.0 °C');
    const qBareC = parsePhysicalQuantity('65 C');

    expect(qZero.dimension).toBe('TEMPERATURE');
    expect(qZero.value).toBe(0);
    expect(qSubZero.value).toBe(-2500);
    expect(qBareC.value).toBe(6500);
  });

  it('normalizes Fahrenheit temperatures (32 °F, 212 °F, -40 °F) accurately', () => {
    expect(parsePhysicalQuantity('32 °F').value).toBe(0);
    expect(parsePhysicalQuantity('212 F').value).toBe(10_000);
    expect(parsePhysicalQuantity('-40 °F').value).toBe(-4000);
  });

  it('normalizes Kelvin temperatures (0 K, 273.15 K, 298.15 K) to centi-Celsius', () => {
    expect(parsePhysicalQuantity('0 K').value).toBe(-27315);
    expect(parsePhysicalQuantity('273.15 K').value).toBe(0);
    expect(parsePhysicalQuantity('298.15 K').value).toBe(2500);
  });

  it('normalizes pressure units (Pa, kPa, bar, psi) to canonical Pa', () => {
    expect(parsePhysicalQuantity('500 Pa').value).toBe(500);
    expect(parsePhysicalQuantity('101.325 kPa').value).toBe(101_325);
    expect(parsePhysicalQuantity('2.1 bar').value).toBe(210_000);
    expect(parsePhysicalQuantity('10 psi').value).toBeCloseTo(68_947.5729, 2);
  });

  it('normalizes torque units (mN·m, mNm, N·m, Nm, kN·m, kNm) to canonical mN·m', () => {
    expect(parsePhysicalQuantity('850 mN·m').value).toBe(850);
    expect(parsePhysicalQuantity('850 mNm').value).toBe(850);
    expect(parsePhysicalQuantity('45 N·m').value).toBe(45_000);
    expect(parsePhysicalQuantity('45 Nm').value).toBe(45_000);
    expect(parsePhysicalQuantity('1.2 kN·m').value).toBe(1_200_000);
    expect(parsePhysicalQuantity('1.2 kNm').value).toBe(1_200_000);
  });

  it('accepts structured { value, unit } input objects', () => {
    const q = parsePhysicalQuantity({ value: 240, unit: 'A' }, 'CURRENT');
    expect(q.value).toBe(240_000);
    expect(q.sourceUnit).toBe('A');
  });

  it('supports scientific notation for valid finite values', () => {
    const q = parsePhysicalQuantity('1.5e2 A');
    expect(q.value).toBe(150_000);
  });

  it('fails closed with DimensionMismatchError on NaN and Infinity literals', () => {
    expect(() => parsePhysicalQuantity('NaN A')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('Infinity V')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-Infinity °C')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity({ value: Number.NaN, unit: 'A' })).toThrow(
      DimensionMismatchError
    );
    expect(() =>
      parsePhysicalQuantity({ value: Number.POSITIVE_INFINITY, unit: 'V' })
    ).toThrow(DimensionMismatchError);
  });

  it('fails closed on scientific notation overflow to Infinity', () => {
    expect(() => parsePhysicalQuantity('1e400 A')).toThrow(DimensionMismatchError);
  });

  it('fails closed on negative current, voltage, pressure, torque, and Kelvin', () => {
    expect(() => parsePhysicalQuantity('-5 A')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-22 kV')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-1 bar')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-10 Nm')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-0.01 K')).toThrow(DimensionMismatchError);
  });

  it('fails closed on temperatures below absolute zero (-273.15 °C / -459.67 °F)', () => {
    expect(parsePhysicalQuantity('-273.15 °C').value).toBe(-27315);
    expect(() => parsePhysicalQuantity('-273.16 °C')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('-500 °F')).toThrow(DimensionMismatchError);
  });

  it('fails closed on unknown or unsupported units (kW, MW, Hz, MA)', () => {
    expect(() => parsePhysicalQuantity('250 kW')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('1 MW')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('50 Hz')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('10 MA')).toThrow(DimensionMismatchError);
  });

  it('fails closed when expectedDimension does not match parsed dimension', () => {
    expect(() => parsePhysicalQuantity('22 kV', 'CURRENT')).toThrow(
      DimensionMismatchError
    );
    expect(() => parsePhysicalQuantity('280 A', 'VOLTAGE')).toThrow(
      DimensionMismatchError
    );
  });

  it('fails closed on empty, missing-unit, trailing-token, or oversized (>128 chars) strings', () => {
    expect(() => parsePhysicalQuantity('')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('   ')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('280')).toThrow(DimensionMismatchError);
    expect(() => parsePhysicalQuantity('280 A extra')).toThrow(
      DimensionMismatchError
    );
    expect(() => parsePhysicalQuantity(`${' '.repeat(140)}10 A`)).toThrow(
      DimensionMismatchError
    );
  });

  it('compares same-dimension quantities accurately across different scale prefixes', () => {
    expect(compareQuantities('0.28 kA', '280 A')).toBe(0);
    expect(compareQuantities('250 A', '0.28 kA')).toBe(-1);
    expect(compareQuantities('310 A', '280000 mA')).toBe(1);
    expect(compareQuantities('273.15 K', '0.00 °C')).toBe(0);
    expect(compareQuantities('1 bar', '100 kPa')).toBe(0);
  });

  it('fails closed with DimensionMismatchError on cross-dimension comparisons', () => {
    expect(() => compareQuantities('22 kV', '280 A')).toThrow(
      DimensionMismatchError
    );
    expect(() => compareQuantities('100 kPa', '25 °C')).toThrow(
      DimensionMismatchError
    );
    expect(() => compareQuantities('50 N·m', '50 V')).toThrow(
      DimensionMismatchError
    );
  });

  it('formats canonical quantities cleanly for telemetry displays', () => {
    expect(formatCanonical(parsePhysicalQuantity('250 A'))).toBe('250000 mA');
    expect(formatCanonical(parsePhysicalQuantity('22 kV'))).toBe('22000000 mV');
    expect(formatCanonical(parsePhysicalQuantity('-25.0 °C'))).toBe('-25.00 °C');
    expect(formatCanonical(parsePhysicalQuantity('2 bar'))).toBe('200000 Pa');
    expect(formatCanonical(parsePhysicalQuantity('12 N·m'))).toBe('12000 mN·m');
  });

  it('executes scalar unit helpers (maToAmps, ampsToMa, mvToKv, kvToMv, centiCToCelsius, celsiusToCentiC)', () => {
    expect(maToAmps(280_000)).toBe(280);
    expect(ampsToMa(240)).toBe(240_000);
    expect(mvToKv(22_000_000)).toBe(22);
    expect(kvToMv(23.5)).toBe(23_500_000);
    expect(centiCToCelsius(-2500)).toBe(-25);
    expect(celsiusToCentiC(38.5)).toBe(3850);
  });

  it('exposes DIMENSION_MISMATCH reasonCode on DimensionMismatchError instances', () => {
    try {
      parsePhysicalQuantity('500 kW');
      expect.unreachable('Expected DimensionMismatchError');
    } catch (err) {
      expect(err).toBeInstanceOf(DimensionMismatchError);
      expect((err as DimensionMismatchError).code).toBe('DIMENSION_MISMATCH');
      expect((err as DimensionMismatchError).reasonCode).toBe('DIMENSION_MISMATCH');
    }
  });
});
