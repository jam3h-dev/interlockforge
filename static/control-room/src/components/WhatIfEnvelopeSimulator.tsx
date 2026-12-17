import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { SlidersHorizontal } from 'lucide-react';
import { evaluateWorkOrderInterlock } from '../../../../src/engine/interlockEngine';
import type { EquipmentAsset, SafetyVerdict, SopEnvelope } from '../../../../src/sql/rowMappers';

export interface WhatIfEnvelopeSimulatorProps {
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  compact?: boolean;
  headerTabs?: React.ReactNode;
  onSimulationChange?: (currentA: number, verdict: SafetyVerdict) => void;
}

function computeCurrentSliderBounds(envelope: SopEnvelope): {
  minCurrentSliderA: number;
  maxCurrentSliderA: number;
  currentStepA: number;
} {
  const sopMaxA = envelope.maxCurrentMa / 1000;
  const maxCurrentSliderA = Math.max(10, Math.ceil(sopMaxA * 1.35));
  const minCurrentSliderA = Math.max(1, Math.floor(sopMaxA * 0.15));
  const currentStepA = maxCurrentSliderA <= 100 ? 0.5 : 1;
  return { minCurrentSliderA, maxCurrentSliderA, currentStepA };
}

function defaultSafeCurrentA(envelope: SopEnvelope): number {
  const { minCurrentSliderA, maxCurrentSliderA } = computeCurrentSliderBounds(envelope);
  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const sopMaxA = Math.max(1, envelope.maxCurrentMa / 1000);
  const safeCeilingA = sopMaxA / (1 + tolRatio);
  const proportionalA = Math.round(Math.min(sopMaxA * 0.72, safeCeilingA * 0.92));
  return Math.max(minCurrentSliderA, Math.min(maxCurrentSliderA, proportionalA));
}

function clampGaugeX(val: number, min: number, max: number): number {
  const span = Math.max(0.0001, max - min);
  return Math.max(0, Math.min(400, Math.round(((val - min) / span) * 400)));
}

export function WhatIfEnvelopeSimulator({
  envelope,
  assets,
  compact = false,
  headerTabs,
  onSimulationChange,
}: WhatIfEnvelopeSimulatorProps): React.ReactElement {
  const midpointKv = Number(
    ((envelope.minVoltageMv + envelope.maxVoltageMv) / 2 / 1_000_000).toFixed(2)
  );
  const midpointTempC = Number(
    ((envelope.minTempCentiC + envelope.maxTempCentiC) / 2 / 100).toFixed(1)
  );

  const { minCurrentSliderA, maxCurrentSliderA, currentStepA } =
    computeCurrentSliderBounds(envelope);

  const [currentA, setCurrentA] = useState<number>(() => defaultSafeCurrentA(envelope));
  const [voltageKv, setVoltageKv] = useState<number>(midpointKv);
  const [tempC, setTempC] = useState<number>(midpointTempC);

  const currentSliderRef = useRef<HTMLInputElement | null>(null);
  const lastEnvelopeIdRef = useRef<string>(envelope.envelopeId);

  useEffect(() => {
    const bounds = computeCurrentSliderBounds(envelope);
    if (lastEnvelopeIdRef.current !== envelope.envelopeId) {
      lastEnvelopeIdRef.current = envelope.envelopeId;
      setCurrentA(defaultSafeCurrentA(envelope));
    } else {
      setCurrentA((prev) =>
        Math.max(bounds.minCurrentSliderA, Math.min(bounds.maxCurrentSliderA, prev))
      );
    }
    setVoltageKv(
      Number(((envelope.minVoltageMv + envelope.maxVoltageMv) / 2 / 1_000_000).toFixed(2))
    );
    setTempC(
      Number(((envelope.minTempCentiC + envelope.maxTempCentiC) / 2 / 100).toFixed(1))
    );
  }, [
    envelope.envelopeId,
    envelope.maxCurrentMa,
    envelope.sensorTolerancePct,
    envelope.minVoltageMv,
    envelope.maxVoltageMv,
    envelope.minTempCentiC,
    envelope.maxTempCentiC,
  ]);

  useEffect(() => {
    const el = currentSliderRef.current;
    if (!el) return;
    const onNativeInput = (): void => {
      const parsed = Number(el.value);
      if (Number.isFinite(parsed)) {
        flushSync(() => {
          setCurrentA(parsed);
        });
      }
    };
    el.addEventListener('input', onNativeInput);
    el.addEventListener('change', onNativeInput);
    return () => {
      el.removeEventListener('input', onNativeInput);
      el.removeEventListener('change', onNativeInput);
    };
  }, []);

  const baselineAssets = useMemo<EquipmentAsset[]>(() => {
    const horizon = (envelope.updatedAtUtc || 1_776_300_000_000) + 86_400_000 * 90;
    if (assets.length === 0) {
      return envelope.requiredIsolations.map((id) => ({
        assetId: id,
        envelopeId: envelope.envelopeId,
        assetName: id,
        assetRole: 'ISOLATION_POINT',
        isIsolated: true,
        lotoLockActive: false,
        lotoHolderWo: null,
        lotoStartUtc: 0,
        lotoEndUtc: 0,
        calibrationCertId: 'SIM-CAL-OK',
        calibrationExpiresAtUtc: horizon,
        updatedAtUtc: envelope.updatedAtUtc || 1_776_300_000_000,
      }));
    }
    return assets.map((asset) => ({
      ...asset,
      isIsolated: envelope.requiredIsolations.includes(asset.assetId) ? true : asset.isIsolated,
      lotoLockActive: false,
      calibrationExpiresAtUtc: Math.max(asset.calibrationExpiresAtUtc, horizon),
    }));
  }, [assets, envelope.envelopeId, envelope.requiredIsolations, envelope.updatedAtUtc]);

  const simStartUtc =
    (envelope.updatedAtUtc || 1_776_300_000_000) + envelope.cooldownMs + 3_600_000;
  const simEndUtc = simStartUtc + 3_600_000;

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: {
      issueKey: 'WHAT-IF-SIM',
      envelopeId: envelope.envelopeId,
      boundSopVersion: envelope.sopVersion,
      plannedCurrentMa: Math.round(currentA * 1000),
      plannedVoltageMv: Math.round(voltageKv * 1_000_000),
      plannedTempCentiC: Math.round(tempC * 100),
      windowStartUtc: simStartUtc,
      windowEndUtc: simEndUtc,
    },
    envelope,
    assets: baselineAssets,
    evaluationTimeUtc: simStartUtc,
  });

  useEffect(() => {
    onSimulationChange?.(currentA, evaluation.verdict);
  }, [currentA, evaluation.verdict, onSimulationChange]);

  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const sopMaxA = envelope.maxCurrentMa / 1000;
  const safeNominalMaxA = sopMaxA / (1 + tolRatio);
  const currentSafeEndX = clampGaugeX(safeNominalMaxA, minCurrentSliderA, maxCurrentSliderA);
  const currentLimitX = clampGaugeX(sopMaxA, minCurrentSliderA, maxCurrentSliderA);

  const minBandKv = envelope.minVoltageMv / 1_000_000;
  const maxBandKv = envelope.maxVoltageMv / 1_000_000;
  const minKvSlider = Math.max(0.1, Number((minBandKv * 0.85).toFixed(2)));
  const maxKvSlider = Math.max(minKvSlider + 1, Number((maxBandKv * 1.15).toFixed(2)));
  const kvLowLimitX = clampGaugeX(minBandKv, minKvSlider, maxKvSlider);
  const kvSafeLowX = clampGaugeX(minBandKv / Math.max(0.5, 1 - tolRatio), minKvSlider, maxKvSlider);
  const kvSafeHighX = clampGaugeX(maxBandKv / (1 + tolRatio), minKvSlider, maxKvSlider);
  const kvHighLimitX = clampGaugeX(maxBandKv, minKvSlider, maxKvSlider);

  const minBandTempC = envelope.minTempCentiC / 100;
  const maxBandTempC = envelope.maxTempCentiC / 100;
  const minTempSlider = Math.floor(minBandTempC) - 15;
  const maxTempSlider = Math.ceil(maxBandTempC) + 20;
  const deltaTempC = evaluation.headroom.deltaTempCentiC / 100;
  const tempLowLimitX = clampGaugeX(minBandTempC, minTempSlider, maxTempSlider);
  const tempSafeLowX = clampGaugeX(minBandTempC + deltaTempC, minTempSlider, maxTempSlider);
  const tempSafeHighX = clampGaugeX(maxBandTempC - deltaTempC, minTempSlider, maxTempSlider);
  const tempHighLimitX = clampGaugeX(maxBandTempC, minTempSlider, maxTempSlider);

  const badgeClass =
    evaluation.verdict === 'CLEAR_TO_ENERGIZE'
      ? 'verdict-clear'
      : evaluation.verdict === 'HOLD_CALIBRATION'
        ? 'verdict-hold'
        : 'verdict-tripped';

  const minVoltageMarginKv =
    Math.min(
      evaluation.headroom.voltageHighHeadroomMv,
      evaluation.headroom.voltageLowHeadroomMv
    ) / 1_000_000;
  const minThermalMarginC =
    Math.min(
      evaluation.headroom.thermalHighHeadroomCentiC,
      evaluation.headroom.thermalLowHeadroomCentiC
    ) / 100;

  const currentMarginA = evaluation.headroom.currentHeadroomMa / 1000;
  const currentBreached = currentMarginA < 0;
  const voltageBreached = minVoltageMarginKv < 0;
  const thermalBreached = minThermalMarginC < 0;

  return (
    <section
      className="scada-panel"
      data-testid="instrument-tab-panel"
      aria-labelledby="simulator-heading"
    >
      <div className="panel-header">
        {headerTabs ? (
          <>
            <h2 id="simulator-heading" className="sr-only">
              Operating Envelope Physics Simulator
            </h2>
            {headerTabs}
          </>
        ) : (
          <div className="panel-title-group">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <h2 id="simulator-heading" className="panel-title">
              What-If Physics (&lt;5ms)
            </h2>
          </div>
        )}
        <code
          data-testid="simulator-verdict"
          className={`verdict-badge tabular-telemetry ${badgeClass}`}
        >
          {evaluation.verdict}
        </code>
      </div>

      <div className="simulator-grid">
        {/* Phase Current Unified Single-Track Overlay Gauge Slider */}
        <div className="gauge-field">
          <div className="slider-header">
            <label htmlFor="sim-slider-current">Phase Current Load</label>
            <span className="tabular-telemetry">
              <strong>{currentA} A</strong> (worst{' '}
              {(evaluation.headroom.worstHighCurrentMa / 1000).toFixed(1)} A ·{' '}
              <strong>MAX {sopMaxA.toFixed(0)} A</strong>)
            </span>
          </div>
          <div className="unified-gauge-track">
            <svg
              className="gauge-band-svg"
              viewBox="0 0 400 14"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect x="0" y="3" width="400" height="8" rx="4" fill="var(--ds-surface-sunken)" />
              <rect
                x="0"
                y="3"
                width={currentSafeEndX}
                height="8"
                rx="3"
                fill="var(--ds-background-success-bold)"
                fillOpacity="0.38"
              />
              <rect
                x={currentSafeEndX}
                y="3"
                width={Math.max(2, currentLimitX - currentSafeEndX)}
                height="8"
                fill="var(--ds-background-warning-bold)"
                fillOpacity="0.58"
              />
              <rect
                x={currentLimitX}
                y="3"
                width={Math.max(0, 400 - currentLimitX)}
                height="8"
                rx="3"
                fill="var(--ds-background-danger-bold)"
                fillOpacity="0.34"
              />
              <line
                x1={currentLimitX}
                y1="0"
                x2={currentLimitX}
                y2="14"
                stroke="var(--ilock-border-danger)"
                strokeWidth="2.5"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <input
              ref={currentSliderRef}
              id="sim-slider-current"
              data-testid="slider-current-a"
              className={`range-slider-overlay ${currentBreached ? 'range-slider-tripped' : ''}`.trim()}
              type="range"
              min={minCurrentSliderA}
              max={maxCurrentSliderA}
              step={currentStepA}
              value={currentA}
              onChange={(e) => setCurrentA(Number(e.target.value))}
            />
          </div>
        </div>

        {!compact ? (
          <>
            {/* Bus Voltage Two-Sided Unified Single-Track Overlay Gauge Slider */}
            <div className="gauge-field">
              <div className="slider-header">
                <label htmlFor="sim-slider-voltage">Bus Operating Voltage</label>
                <span className="tabular-telemetry">
                  <strong>{voltageKv.toFixed(2)} kV</strong> ({minBandKv.toFixed(2)}–
                  {maxBandKv.toFixed(2)} kV)
                </span>
              </div>
              <div className="unified-gauge-track">
                <svg
                  className="gauge-band-svg"
                  viewBox="0 0 400 14"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <rect x="0" y="3" width="400" height="8" rx="4" fill="var(--ds-surface-sunken)" />
                  <rect
                    x="0"
                    y="3"
                    width={kvLowLimitX}
                    height="8"
                    rx="3"
                    fill="var(--ds-background-danger-bold)"
                    fillOpacity="0.34"
                  />
                  <rect
                    x={kvLowLimitX}
                    y="3"
                    width={Math.max(2, kvSafeLowX - kvLowLimitX)}
                    height="8"
                    fill="var(--ds-background-warning-bold)"
                    fillOpacity="0.58"
                  />
                  <rect
                    x={kvSafeLowX}
                    y="3"
                    width={Math.max(4, kvSafeHighX - kvSafeLowX)}
                    height="8"
                    fill="var(--ds-background-success-bold)"
                    fillOpacity="0.38"
                  />
                  <rect
                    x={kvSafeHighX}
                    y="3"
                    width={Math.max(2, kvHighLimitX - kvSafeHighX)}
                    height="8"
                    fill="var(--ds-background-warning-bold)"
                    fillOpacity="0.58"
                  />
                  <rect
                    x={kvHighLimitX}
                    y="3"
                    width={Math.max(0, 400 - kvHighLimitX)}
                    height="8"
                    rx="3"
                    fill="var(--ds-background-danger-bold)"
                    fillOpacity="0.34"
                  />
                  <line
                    x1={kvLowLimitX}
                    y1="0"
                    x2={kvLowLimitX}
                    y2="14"
                    stroke="var(--ilock-border-danger)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                  <line
                    x1={kvHighLimitX}
                    y1="0"
                    x2={kvHighLimitX}
                    y2="14"
                    stroke="var(--ilock-border-danger)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                <input
                  id="sim-slider-voltage"
                  data-testid="slider-voltage-kv"
                  className={`range-slider-overlay ${voltageBreached ? 'range-slider-tripped' : ''}`.trim()}
                  type="range"
                  min={minKvSlider}
                  max={maxKvSlider}
                  step="0.05"
                  value={voltageKv}
                  onChange={(e) => setVoltageKv(Number(e.target.value))}
                />
              </div>
            </div>

            {/* Kelvin-Referenced Thermal Unified Single-Track Overlay Gauge Slider */}
            <div className="gauge-field">
              <div className="slider-header">
                <label htmlFor="sim-slider-temp">Bay Thermal Setpoint</label>
                <span className="tabular-telemetry">
                  <strong>{tempC.toFixed(1)} °C</strong> (±{deltaTempC.toFixed(2)} °C Kelvin)
                </span>
              </div>
              <div className="unified-gauge-track">
                <svg
                  className="gauge-band-svg"
                  viewBox="0 0 400 14"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <rect x="0" y="3" width="400" height="8" rx="4" fill="var(--ds-surface-sunken)" />
                  <rect
                    x="0"
                    y="3"
                    width={tempLowLimitX}
                    height="8"
                    rx="3"
                    fill="var(--ds-background-danger-bold)"
                    fillOpacity="0.34"
                  />
                  <rect
                    x={tempLowLimitX}
                    y="3"
                    width={Math.max(2, tempSafeLowX - tempLowLimitX)}
                    height="8"
                    fill="var(--ds-background-warning-bold)"
                    fillOpacity="0.58"
                  />
                  <rect
                    x={tempSafeLowX}
                    y="3"
                    width={Math.max(4, tempSafeHighX - tempSafeLowX)}
                    height="8"
                    fill="var(--ds-background-success-bold)"
                    fillOpacity="0.38"
                  />
                  <rect
                    x={tempSafeHighX}
                    y="3"
                    width={Math.max(2, tempHighLimitX - tempSafeHighX)}
                    height="8"
                    fill="var(--ds-background-warning-bold)"
                    fillOpacity="0.58"
                  />
                  <rect
                    x={tempHighLimitX}
                    y="3"
                    width={Math.max(0, 400 - tempHighLimitX)}
                    height="8"
                    rx="3"
                    fill="var(--ds-background-danger-bold)"
                    fillOpacity="0.34"
                  />
                  <line
                    x1={tempLowLimitX}
                    y1="0"
                    x2={tempLowLimitX}
                    y2="14"
                    stroke="var(--ilock-border-danger)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                  <line
                    x1={tempHighLimitX}
                    y1="0"
                    x2={tempHighLimitX}
                    y2="14"
                    stroke="var(--ilock-border-danger)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                <input
                  id="sim-slider-temp"
                  data-testid="slider-temp-c"
                  className={`range-slider-overlay ${thermalBreached ? 'range-slider-tripped' : ''}`.trim()}
                  type="range"
                  min={minTempSlider}
                  max={maxTempSlider}
                  step="0.5"
                  value={tempC}
                  onChange={(e) => setTempC(Number(e.target.value))}
                />
              </div>
            </div>

            {/* Single-Line Tabular Telemetry Headroom Strip (Zero Nested Cards) */}
            <div className="simulator-headroom-strip tabular-telemetry">
              <span>
                Current Margin:{' '}
                <strong className={currentBreached ? 'headroom-item-breach' : 'headroom-item-val'}>
                  {(currentMarginA >= 0 ? '+' : '') + currentMarginA.toFixed(1)} A
                </strong>
              </span>
              <span>
                Voltage Margin:{' '}
                <strong className={voltageBreached ? 'headroom-item-breach' : 'headroom-item-val'}>
                  {(minVoltageMarginKv >= 0 ? '+' : '') + minVoltageMarginKv.toFixed(2)} kV
                </strong>
              </span>
              <span>
                Thermal Margin:{' '}
                <strong className={thermalBreached ? 'headroom-item-breach' : 'headroom-item-val'}>
                  {(minThermalMarginC >= 0 ? '+' : '') + minThermalMarginC.toFixed(1)} °C
                </strong>
              </span>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
