# Deterministic LOTO, Calibration & Operating-Envelope Rules

This reference summarizes the exact physical equations and fail-closed invariants enforced by `src/engine/interlockEngine.ts` and `src/engine/units.ts`.

## 1. Canonical Internal Base Units

All telemetry and SOP limits are normalized via a bounded linear character scanner (`0` nested backtracking regexes):

| Dimension | Accepted Input Units | Canonical Base Unit |
| :--- | :--- | :--- |
| Electric Current | `mA`, `A`, `kA` | milliamperes (`mA`) |
| Electric Potential | `mV`, `V`, `kV` | millivolts (`mV`) |
| Temperature | `C`, `°C`, `F`, `°F`, `K` | centi-Celsius (`0.01 °C`, absolute zero `-27315`) |
| Pressure | `Pa`, `kPa`, `bar`, `psi` | Pascals (`Pa`) |
| Torque | `mN·m`, `N·m` (`Nm`), `kN·m` | milli-Newton-meters (`mN·m`) |

Any `NaN`, `Infinity`, negative magnitude (below `0` for current/voltage/pressure/torque/Kelvin or `< -273.15 °C`), unknown unit, or cross-dimension comparison raises `DimensionMismatchError` and fails closed as `INTERLOCK_TRIPPED` (`DIMENSION_MISMATCH`).

## 2. Worst-Case Sensor Tolerance & Kelvin-Referenced Thermal Uncertainty

Given `tolRatio = Math.max(0, sensorTolerancePct) / 100`:

```text
worstHighCurrentMa = plannedCurrentMa + Math.abs(plannedCurrentMa) * tolRatio
worstHighVoltageMv = plannedVoltageMv + Math.abs(plannedVoltageMv) * tolRatio
worstLowVoltageMv  = plannedVoltageMv - Math.abs(plannedVoltageMv) * tolRatio
deltaTempCentiC    = Math.max(
  tempToleranceFloorCentiC,
  Math.round(Math.abs(plannedTempCentiC + 27315) * tolRatio)
)
```

Referencing thermal tolerance to absolute Kelvin (`plannedTempCentiC + 27315`) combined with the instrument uncertainty floor (`tempToleranceFloorCentiC`, default `100` = `1.00 °C`) eliminates the classic zero-crossing singularity at `0.00 °C` and preserves realistic sensor uncertainty at sub-zero ambient temperatures (`-25.0 °C`).

## 3. Verdict Precedence

1. **`INTERLOCK_TRIPPED`** if any physical or procedural safety boundary fails:
   - `INVALID_TIME_WINDOW`: `windowStartUtc >= windowEndUtc` or `cooldownMs < 0`.
   - `ENVELOPE_CURRENT_BREACH`: `worstHighCurrentMa > envelope.maxCurrentMa`.
   - `ENVELOPE_VOLTAGE_BREACH`: `worstHighVoltageMv > envelope.maxVoltageMv || worstLowVoltageMv < envelope.minVoltageMv`.
   - `ENVELOPE_THERMAL_HIGH_BREACH`: `plannedTempCentiC + deltaTempCentiC > envelope.maxTempCentiC`.
   - `ENVELOPE_THERMAL_LOW_BREACH`: `plannedTempCentiC - deltaTempCentiC < envelope.minTempCentiC`.
   - `ACTIVE_LOTO_COLLISION`: `windowStartUtc < lotoEndUtc + cooldownMs && lotoStartUtc < windowEndUtc + cooldownMs`.
   - `MISSING_REQUIRED_ISOLATION`: any asset role in `envelope.requiredIsolations` is not isolated.
   - `SOP_REVISION_DRIFT`: `boundSopVersion < envelope.sopVersion`.
2. **`HOLD_CALIBRATION`** (`CALIBRATION_EXPIRED`) if no trip condition is active, but any required equipment asset has `calibrationExpiresAtUtc <= Math.max(evaluationTimeUtc, windowEndUtc)`.
3. **`CLEAR_TO_ENERGIZE`** only when 100% of envelope, LOTO, isolation, SOP revision, and calibration checks pass. Only `CLEAR_TO_ENERGIZE` evaluations can mint a SHA-256 `PTW-2026-<HASH8>` Permit-to-Work certificate.
