import React, { useState } from 'react';
import { Cpu } from 'lucide-react';
import type {
  EquipmentAsset,
  SopEnvelope,
  WorkOrderInterlock,
} from '../../../../src/sql/rowMappers';

export interface BaySchematicSvgProps {
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  workOrders: WorkOrderInterlock[];
  simulatedCurrentA?: number;
  simulatedTripped?: boolean;
}

function formatConciseAssetRole(rawRole: string): string {
  const upper = rawRole.trim().toUpperCase();
  const mapped =
    upper === 'EARTH_SWITCH'
      ? 'EARTH SW'
      : upper === 'DISCONNECTOR'
        ? 'DISCONNECT'
        : upper === 'ISOLATION_POINT'
          ? 'ISOLATION'
          : upper.replace(/_/g, ' ');
  return mapped.slice(0, 11);
}

export function BaySchematicSvg({
  envelope,
  assets,
  workOrders,
  simulatedCurrentA,
  simulatedTripped = false,
}: BaySchematicSvgProps): React.ReactElement {
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  const trippedCount = workOrders.filter((wo) => wo.verdict === 'INTERLOCK_TRIPPED').length;
  const holdCount = workOrders.filter((wo) => wo.verdict === 'HOLD_CALIBRATION').length;
  const activeLotoAssets = assets.filter((a) => a.lotoLockActive);
  const primaryLoto = activeLotoAssets[0] ?? assets[0] ?? null;
  const breakerAsset =
    assets.find((a) =>
      /breaker|cb|contactor|valve/i.test(`${a.assetId} ${a.assetName} ${a.assetRole}`)
    ) ??
    assets[0] ??
    null;
  const sensorAsset =
    assets.find((a) =>
      /ct|pt|sensor|probe|transducer|gauge|rel/i.test(`${a.assetId} ${a.assetName} ${a.assetRole}`)
    ) ??
    assets[assets.length - 1] ??
    null;

  const hasFault = trippedCount > 0 || simulatedTripped;
  const isBreakerIsolated = Boolean(breakerAsset?.isIsolated || activeLotoAssets.length > 0);

  const maxCurrentA = (envelope.maxCurrentMa / 1000).toFixed(1);
  const nominalKv = ((envelope.minVoltageMv + envelope.maxVoltageMv) / 2 / 1_000_000).toFixed(2);
  const midpointTempC = ((envelope.minTempCentiC + envelope.maxTempCentiC) / 200).toFixed(1);
  const liveCurrentLabel =
    simulatedCurrentA !== undefined ? `${simulatedCurrentA.toFixed(0)} A` : `${maxCurrentA} A`;

  const selectedAsset =
    assets.find((a) => a.assetId === selectedAssetId) ?? primaryLoto ?? assets[0] ?? null;

  const lineStroke = hasFault ? 'var(--scada-line-fault)' : 'var(--scada-line-normal)';

  return (
    <section className="scada-panel" aria-labelledby="schematic-heading">
      <div className="panel-header">
        <div className="panel-title-group">
          <Cpu size={15} aria-hidden="true" />
          <h2 id="schematic-heading" className="panel-title">
            IEC 60617 Single-Line Schematic — {envelope.siteCode}
          </h2>
        </div>
        <code
          className={`verdict-badge tabular-telemetry ${
            hasFault ? 'verdict-tripped' : holdCount > 0 ? 'verdict-hold' : 'verdict-clear'
          }`}
        >
          {hasFault
            ? trippedCount === 0
              ? 'WHAT-IF OVERLOAD · SIM TRIPPED'
              : `FAULT LOCKOUT · ${trippedCount} TRIPPED`
            : holdCount > 0
              ? `CAL HOLD · ${holdCount}`
              : 'BUSBAR NOMINAL'}
        </code>
      </div>

      <div className="schematic-viewport">
        <svg
          className="schematic-svg"
          viewBox="0 0 640 198"
          role="img"
          aria-label={`CAD IEC 60617 single-line schematic for ${envelope.title} showing dual-line energized busbar, knife disconnector, circuit breaker, 3-step earth switch with LOTO tagout padlock, twin-core CT ANSI 50/51 relay, and digital IED telemetry readout`}
        >
          <defs>
            <pattern id="cad-grid-16" width="16" height="16" patternUnits="userSpaceOnUse">
              <path
                d="M 16 0 L 0 0 0 16"
                fill="none"
                stroke="var(--scada-grid-stroke)"
                strokeWidth="0.75"
                strokeOpacity="0.35"
              />
            </pattern>
          </defs>

          {/* CAD Micro-Grid Surface & Blueprint Corner Registration Ticks */}
          <rect x="2" y="2" width="636" height="194" rx="4" fill="url(#cad-grid-16)" />
          <path
            d="M 8 18 V 8 H 18 M 622 8 H 632 V 18 M 8 180 V 190 H 18 M 622 190 H 632 V 180"
            fill="none"
            stroke="var(--ilock-border-strong)"
            strokeWidth="1.25"
          />

          {/* Heavy Dual-Line Energized Primary Busbar */}
          <line
            x1="24"
            y1="34"
            x2="448"
            y2="34"
            stroke="var(--scada-busbar-energized)"
            strokeWidth="4.5"
            strokeLinecap="round"
          />
          <line
            x1="24"
            y1="40"
            x2="448"
            y2="40"
            stroke="var(--scada-busbar-energized)"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <text
            className="schematic-label"
            x="24"
            y="23"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            BUS A · {nominalKv} kV ({envelope.siteCode})
          </text>

          {/* Feeder Node Tap Drop */}
          <circle cx="72" cy="37" r="5" fill="var(--scada-busbar-energized)" />
          <line x1="72" y1="40" x2="72" y2="104" stroke={lineStroke} strokeWidth="3" />
          <line x1="72" y1="104" x2="118" y2="104" stroke={lineStroke} strokeWidth="3" />

          {/* IEC 60617 Open-Air-Gap Knife Disconnector (DS-01) + Dashed Mechanical Linkage */}
          <circle cx="122" cy="104" r="3.5" fill="none" stroke={lineStroke} strokeWidth="2.2" />
          {isBreakerIsolated ? (
            <>
              <line
                x1="125"
                y1="102"
                x2="165"
                y2="78"
                stroke="var(--scada-line-open)"
                strokeWidth="3"
                strokeLinecap="round"
              />
              <line
                x1="146"
                y1="90"
                x2="146"
                y2="118"
                stroke="var(--scada-line-open)"
                strokeWidth="1.3"
                strokeDasharray="3 2"
              />
            </>
          ) : (
            <line x1="125" y1="104" x2="168" y2="104" stroke={lineStroke} strokeWidth="3" />
          )}
          <line x1="170" y1="97" x2="170" y2="111" stroke={lineStroke} strokeWidth="2.2" />
          <text
            className="schematic-label"
            x="108"
            y="67"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            {isBreakerIsolated ? 'DS-01 OPEN' : 'DS-01 CLOSED'}
          </text>

          {/* Bus Segment to IEC Circuit Breaker */}
          <line x1="170" y1="104" x2="218" y2="104" stroke={lineStroke} strokeWidth="3" />

          {/* IEC Circuit Breaker Housing (CB-204) with Status LED & Interrupt Cross */}
          <rect
            x="218"
            y="80"
            width="58"
            height="48"
            rx="4"
            fill="var(--ds-surface-raised)"
            stroke={hasFault ? 'var(--ilock-border-danger)' : 'var(--ilock-border-strong)'}
            strokeWidth="2.4"
          />
          <circle
            cx="228"
            cy="90"
            r="3.2"
            fill={hasFault ? 'var(--scada-line-fault)' : 'var(--ds-background-success-bold)'}
          />
          <line
            x1="238"
            y1="93"
            x2="258"
            y2="115"
            stroke={hasFault ? 'var(--scada-line-fault)' : lineStroke}
            strokeWidth="2.4"
          />
          <line
            x1="258"
            y1="93"
            x2="238"
            y2="115"
            stroke={hasFault ? 'var(--scada-line-fault)' : lineStroke}
            strokeWidth="2.4"
          />
          <text
            className="schematic-label"
            x="216"
            y="67"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            {breakerAsset ? breakerAsset.assetId.replace('ASSET-', '') : 'CB-204'}
          </text>
          <text
            className="schematic-label"
            x="208"
            y="147"
            fill={hasFault ? 'var(--scada-line-fault)' : 'var(--ds-text-subtle)'}
            fontSize="14"
            fontWeight="600"
          >
            {hasFault ? 'TRIP LOCKOUT' : 'ARMED'}
          </text>

          {/* Line from Breaker to Earth Switch & Twin-Core CT */}
          <line x1="276" y1="104" x2="462" y2="104" stroke={lineStroke} strokeWidth="3" />

          {/* 3-Step Earth Switch (ES-204) + Vector Tagout Hasp & LOTO Padlock */}
          <circle cx="322" cy="104" r="3.5" fill={lineStroke} />
          <line
            x1="322"
            y1="104"
            x2="322"
            y2="152"
            stroke="var(--scada-line-normal)"
            strokeWidth="2.4"
          />
          <line
            x1="306"
            y1="152"
            x2="338"
            y2="152"
            stroke="var(--scada-line-normal)"
            strokeWidth="2.4"
          />
          <line
            x1="311"
            y1="158"
            x2="333"
            y2="158"
            stroke="var(--scada-line-normal)"
            strokeWidth="2"
          />
          <line
            x1="316"
            y1="164"
            x2="328"
            y2="164"
            stroke="var(--scada-line-normal)"
            strokeWidth="2"
          />

          {/* Tagout Hasp & Padlock */}
          <rect
            x="344"
            y="132"
            width="22"
            height="18"
            rx="3"
            fill={
              activeLotoAssets.length > 0
                ? 'var(--scada-padlock-fill)'
                : 'var(--ds-surface-sunken)'
            }
            stroke="var(--ilock-border-strong)"
            strokeWidth="1.6"
          />
          <path
            d="M 350 132 V 126 A 5 5 0 0 1 360 126 V 132"
            fill="none"
            stroke="var(--ds-text)"
            strokeWidth="2"
          />
          <circle cx="355" cy="141" r="1.8" fill="var(--ds-surface-raised)" />
          <text
            className="schematic-label"
            x="344"
            y="167"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            {activeLotoAssets.length > 0
              ? `LOTO · ${primaryLoto?.lotoHolderWo ?? 'LOCKED'}`
              : 'LOTO CLEAR'}
          </text>

          {/* Twin-Core CT + ANSI 50/51 Protective Relay Node */}
          <circle
            cx="396"
            cy="104"
            r="12"
            fill="none"
            stroke={holdCount > 0 ? 'var(--ilock-border-warning)' : lineStroke}
            strokeWidth="2.4"
          />
          <circle
            cx="410"
            cy="104"
            r="12"
            fill="none"
            stroke={holdCount > 0 ? 'var(--ilock-border-warning)' : lineStroke}
            strokeWidth="2.4"
          />
          <line
            x1="403"
            y1="92"
            x2="403"
            y2="74"
            stroke={holdCount > 0 ? 'var(--ilock-border-warning)' : 'var(--ilock-border-strong)'}
            strokeWidth="1.6"
          />
          <rect
            x="370"
            y="50"
            width="68"
            height="24"
            rx="4"
            fill="var(--ds-surface-raised)"
            stroke={holdCount > 0 ? 'var(--ilock-border-warning)' : 'var(--ilock-border-strong)'}
            strokeWidth="1.8"
          />
          <text
            className="schematic-label"
            x="376"
            y="67"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            50/51
          </text>

          {/* Right-Hand Digital Bay IED Readout Panel */}
          <rect
            x="462"
            y="24"
            width="164"
            height="136"
            rx="5"
            fill="var(--ds-surface-raised)"
            stroke="var(--ilock-border-strong)"
            strokeWidth="2"
          />
          <line
            x1="462"
            y1="49"
            x2="626"
            y2="49"
            stroke="var(--ds-border)"
            strokeWidth="1.2"
          />
          <text
            className="schematic-label"
            x="472"
            y="42"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            BAY IED TELEMETRY
          </text>
          <text
            className="schematic-label"
            x="472"
            y="71"
            fill="var(--ds-text-subtle)"
            fontSize="14"
            fontWeight="500"
          >
            V-BUS: {nominalKv} kV
          </text>
          <text
            className="schematic-label"
            x="472"
            y="95"
            fill={simulatedTripped ? 'var(--scada-line-fault)' : 'var(--ds-text)'}
            fontSize="14"
            fontWeight="600"
          >
            I-SIM: {liveCurrentLabel}
          </text>
          <text
            className="schematic-label"
            x="472"
            y="119"
            fill="var(--ds-text-subtle)"
            fontSize="14"
            fontWeight="500"
          >
            TEMP: {midpointTempC} °C
          </text>
          <text
            className="schematic-label"
            x="472"
            y="143"
            fill="var(--ds-text)"
            fontSize="14"
            fontWeight="600"
          >
            SOP MAX: {maxCurrentA} A
          </text>

          {/* Bottom Engineering Parameter Legend */}
          <text
            className="schematic-label"
            x="24"
            y="188"
            fill="var(--ds-text-subtle)"
            fontSize="14"
            fontWeight="500"
          >
            {sensorAsset ? sensorAsset.assetId.replace('ASSET-', '') : 'REL-204'} (±
            {envelope.sensorTolerancePct}%) · +{Math.round(envelope.cooldownMs / 60000)}m COOLDOWN
          </text>
        </svg>
      </div>

      {/* Integrated Segmented Bay Equipment Status Dock */}
      <div className="equipment-dock-strip" role="group" aria-label="Bay equipment status strip">
        {assets.map((asset) => {
          const isSelected = selectedAsset?.assetId === asset.assetId;
          const shortId = asset.assetId.replace('ASSET-', '');
          const isProtectiveRelayOrSensor =
            /RELAY|SENSOR/i.test(asset.assetRole) ||
            /REL|CT|PT|IMD|COOL|PT100/i.test(asset.assetId);
          const stateText = asset.lotoLockActive
            ? 'LOTO'
            : isProtectiveRelayOrSensor
              ? 'ARMED'
              : asset.isIsolated
                ? 'ISOLATED'
                : 'ENERGIZED';
          return (
            <button
              key={asset.assetId}
              type="button"
              className="equipment-dock-btn tabular-telemetry"
              onClick={() => setSelectedAssetId(asset.assetId)}
              aria-pressed={isSelected}
            >
              <span>
                <strong>{shortId}</strong> · {formatConciseAssetRole(asset.assetRole)}
              </span>
              <span>{stateText}</span>
            </button>
          );
        })}
      </div>

      {selectedAsset ? (
        <div className="schematic-legend">
          <span>
            <strong>{selectedAsset.assetName}</strong>
          </span>
          <span className="tabular-telemetry">
            {selectedAsset.calibrationCertId} · Exp{' '}
            {new Date(selectedAsset.calibrationExpiresAtUtc).toISOString().slice(0, 10)}
          </span>
        </div>
      ) : null}
    </section>
  );
}
