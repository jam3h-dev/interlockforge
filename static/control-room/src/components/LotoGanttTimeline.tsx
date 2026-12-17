import React from 'react';
import { Clock } from 'lucide-react';
import type {
  EquipmentAsset,
  SopEnvelope,
  WorkOrderInterlock,
} from '../../../../src/sql/rowMappers';

export interface LotoGanttTimelineProps {
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  workOrders: WorkOrderInterlock[];
}

function formatUtcHm(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '00:00Z';
  }
  const iso = new Date(ms).toISOString();
  return `${iso.slice(11, 16)}Z`;
}

export function LotoGanttTimeline({
  envelope,
  assets,
  workOrders,
}: LotoGanttTimelineProps): React.ReactElement {
  const activeLotoAssets = assets.filter(
    (a) => a.lotoLockActive && a.lotoEndUtc > a.lotoStartUtc
  );

  const timePoints: number[] = [];
  for (const asset of activeLotoAssets) {
    timePoints.push(asset.lotoStartUtc, asset.lotoEndUtc + envelope.cooldownMs);
  }
  for (const wo of workOrders) {
    if (wo.windowEndUtc > wo.windowStartUtc) {
      timePoints.push(wo.windowStartUtc, wo.windowEndUtc);
    }
  }

  const fallbackNow = envelope.updatedAtUtc || 1_776_300_000_000;
  const minTime = timePoints.length > 0 ? Math.min(...timePoints) : fallbackNow;
  const maxTime =
    timePoints.length > 0
      ? Math.max(...timePoints, minTime + 3_600_000)
      : fallbackNow + 7_200_000;
  const spanMs = Math.max(1, maxTime - minTime);

  const toX = (t: number): number => {
    const clamped = Math.max(minTime, Math.min(maxTime, t));
    return Math.round(((clamped - minTime) / spanMs) * 400) + 10;
  };

  // 4 evenly spaced UTC grid tick markers across 10..410 viewBox
  const tickFractions = [0, 0.3333, 0.6667, 1];
  const tickTimes = tickFractions.map((f) => Math.round(minTime + spanMs * f));
  const tickXs = [10, 143, 277, 410];

  // Combined Active LOTO + Cooldown Hazard Band coordinates
  const primaryLoto = activeLotoAssets[0] ?? null;
  const hazardStartX = primaryLoto ? toX(primaryLoto.lotoStartUtc) : null;
  const hazardEndX = primaryLoto
    ? toX(primaryLoto.lotoEndUtc + envelope.cooldownMs)
    : null;
  const hazardWidth =
    hazardStartX !== null && hazardEndX !== null
      ? Math.max(6, hazardEndX - hazardStartX)
      : 0;

  return (
    <section
      className="scada-panel"
      data-testid="loto-gantt-timeline"
      aria-labelledby="gantt-heading"
    >
      <div className="panel-header">
        <div className="panel-title-group">
          <Clock size={15} aria-hidden="true" />
          <h2 id="gantt-heading" className="panel-title">
            Temporal LOTO &amp; Cooldown Hazard Timeline
          </h2>
        </div>
        <span className="meta-pill tabular-telemetry">
          +{Math.round(envelope.cooldownMs / 60000)}m Discharge Guard
        </span>
      </div>

      {/* Synchronized 4-Tick UTC Axis Header */}
      <div className="gantt-axis-header tabular-telemetry" aria-hidden="true">
        <span>Asset / Work Order</span>
        <div className="gantt-ticks-row">
          {tickTimes.map((t, idx) => (
            <span key={idx}>{formatUtcHm(t)}</span>
          ))}
        </div>
        <span>UTC Window</span>
      </div>

      <div className="gantt-list">
        {activeLotoAssets.map((asset) => {
          const xStart = toX(asset.lotoStartUtc);
          const xLockEnd = toX(asset.lotoEndUtc);
          const xCooldownEnd = toX(asset.lotoEndUtc + envelope.cooldownMs);
          const lockWidth = Math.max(6, xLockEnd - xStart);
          const cooldownWidth = Math.max(4, xCooldownEnd - xLockEnd);

          return (
            <div key={asset.assetId} className="gantt-row">
              <div className="gantt-row-label tabular-telemetry">
                <strong>{asset.assetId.replace('ASSET-', '')}</strong> ({asset.lotoHolderWo ?? 'LOCK'})
              </div>
              <svg
                className="gantt-track-svg"
                viewBox="0 0 420 18"
                role="img"
                aria-label={`LOTO lock on ${asset.assetId} from ${formatUtcHm(asset.lotoStartUtc)} to ${formatUtcHm(asset.lotoEndUtc)} plus cooldown`}
              >
                <rect
                  x="10"
                  y="3"
                  width="400"
                  height="12"
                  rx="3"
                  fill="var(--ds-surface-sunken)"
                />
                {hazardStartX !== null && hazardWidth > 0 ? (
                  <rect
                    x={hazardStartX}
                    y="0"
                    width={hazardWidth}
                    height="18"
                    fill="var(--scada-hazard-band)"
                  />
                ) : null}
                {tickXs.map((tx) => (
                  <line
                    key={tx}
                    x1={tx}
                    y1="0"
                    x2={tx}
                    y2="18"
                    stroke="var(--ds-border)"
                    strokeWidth="1"
                    strokeDasharray="2 2"
                  />
                ))}
                <rect
                  x={xStart}
                  y="3"
                  width={lockWidth}
                  height="12"
                  rx="2.5"
                  fill="var(--ds-background-warning-bold)"
                />
                <rect
                  x={xLockEnd}
                  y="3"
                  width={cooldownWidth}
                  height="12"
                  rx="2"
                  fill="var(--ilock-border-danger)"
                />
              </svg>
              <div className="tabular-telemetry telemetry-sub">
                {formatUtcHm(asset.lotoStartUtc)}–{formatUtcHm(asset.lotoEndUtc + envelope.cooldownMs)}
              </div>
            </div>
          );
        })}

        {workOrders.map((wo) => {
          const invalidWindow = wo.windowStartUtc >= wo.windowEndUtc;
          const xStart = invalidWindow ? 10 : toX(wo.windowStartUtc);
          const xEnd = invalidWindow ? 60 : toX(wo.windowEndUtc);
          const width = Math.max(8, xEnd - xStart);
          const barFill =
            wo.verdict === 'INTERLOCK_TRIPPED'
              ? 'var(--ds-background-danger-bold)'
              : wo.verdict === 'HOLD_CALIBRATION'
                ? 'var(--ds-background-warning-bold)'
                : 'var(--ds-background-success-bold)';

          return (
            <div key={wo.workOrderId} className="gantt-row">
              <div className="gantt-row-label tabular-telemetry">
                <strong>{wo.issueKey}</strong> · {(wo.plannedCurrentMa / 1000).toFixed(0)} A
              </div>
              <svg
                className="gantt-track-svg"
                viewBox="0 0 420 18"
                role="img"
                aria-label={`Switching window for ${wo.issueKey}: ${wo.verdict}`}
              >
                <rect
                  x="10"
                  y="3"
                  width="400"
                  height="12"
                  rx="3"
                  fill="var(--ds-surface-sunken)"
                />
                {hazardStartX !== null && hazardWidth > 0 ? (
                  <rect
                    x={hazardStartX}
                    y="0"
                    width={hazardWidth}
                    height="18"
                    fill="var(--scada-hazard-band)"
                  />
                ) : null}
                {tickXs.map((tx) => (
                  <line
                    key={tx}
                    x1={tx}
                    y1="0"
                    x2={tx}
                    y2="18"
                    stroke="var(--ds-border)"
                    strokeWidth="1"
                    strokeDasharray="2 2"
                  />
                ))}
                <rect
                  x={xStart}
                  y="3"
                  width={width}
                  height="12"
                  rx="2.5"
                  fill={barFill}
                />
              </svg>
              <div className="tabular-telemetry telemetry-sub">
                {formatUtcHm(wo.windowStartUtc)}–{formatUtcHm(wo.windowEndUtc)}
              </div>
            </div>
          );
        })}
      </div>

      <div className="schematic-legend">
        <span>Shaded Zone: Active LOTO + Cooldown Hazard</span>
        <span>Red: Collision / Overload</span>
        <span>Green: Safe Window</span>
      </div>
    </section>
  );
}
