import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { evaluateWorkOrderInterlock } from '../../../../src/engine/interlockEngine';
import type {
  EquipmentAsset,
  SafetyVerdict,
  SopEnvelope,
  WorkOrderInterlock,
} from '../../../../src/sql/rowMappers';

export interface IssuePanelCompactStripProps {
  hostIssueKey: string;
  siteUrl: string | null;
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  workOrders: WorkOrderInterlock[];
  onAskRovo: (workOrder: WorkOrderInterlock) => Promise<void>;
  onOpenPtwDrawer: (workOrder: WorkOrderInterlock) => void;
  onQuickBindIssue: (issueKey: string) => Promise<void>;
  onConfigureLoad?: (issueKey: string) => void;
}

function verdictBadgeClass(verdict: SafetyVerdict): string {
  if (verdict === 'CLEAR_TO_ENERGIZE') return 'verdict-clear';
  if (verdict === 'HOLD_CALIBRATION') return 'verdict-hold';
  return 'verdict-tripped';
}

function verdictRailColor(verdict: SafetyVerdict): string {
  if (verdict === 'CLEAR_TO_ENERGIZE') return 'var(--ds-background-success-bold)';
  if (verdict === 'HOLD_CALIBRATION') return 'var(--ds-background-warning-bold)';
  return 'var(--ds-background-danger-bold)';
}

export function IssuePanelCompactStrip({
  hostIssueKey,
  siteUrl,
  envelope,
  assets,
  workOrders,
  onAskRovo,
  onOpenPtwDrawer,
  onQuickBindIssue,
  onConfigureLoad,
}: IssuePanelCompactStripProps): React.ReactElement {
  const [binding, setBinding] = useState(false);

  const normalizedKey = hostIssueKey.trim().toUpperCase();
  const boundWo =
    workOrders.find((w) => w.issueKey.toUpperCase() === normalizedKey) ?? null;

  if (!boundWo) {
    const handleQuickBind = async (): Promise<void> => {
      setBinding(true);
      try {
        await onQuickBindIssue(normalizedKey);
      } finally {
        setBinding(false);
      }
    };

    return (
      <section
        data-testid="unbound-issue-card"
        className="scada-panel"
        aria-labelledby="unbound-issue-heading"
      >
        <div className="issue-panel-framed">
          <svg
            className="issue-panel-rail-svg"
            viewBox="0 0 4 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <rect width="4" height="100" rx="2" fill="var(--ilock-brand-bold)" />
          </svg>

          <div className="issue-panel-inner">
            <div className="panel-header">
              <div className="panel-title-group">
                <h1 id="unbound-issue-heading" className="issue-panel-title">
                  Unbound Work Order ({normalizedKey})
                </h1>
              </div>
              <span className="meta-pill tabular-telemetry">
                {envelope.siteCode} · SOP v{envelope.sopVersion}
              </span>
            </div>

            <p>
              Ticket <strong className="tabular-telemetry">{normalizedKey}</strong> is not yet
              registered against <strong>{envelope.title}</strong>. Bind this ticket to enforce
              deterministic LOTO, calibration, and physical operating bounds.
            </p>

            <div className="issue-panel-sunken-grid">
              <div className="issue-panel-sunken-cell">
                <span className="sunken-cell-label">Active SOP Current Ceiling</span>
                <span className="sunken-cell-val tabular-telemetry">
                  {(envelope.maxCurrentMa / 1000).toFixed(1)} A (±
                  {envelope.sensorTolerancePct.toFixed(1)}% tol)
                </span>
              </div>
              <div className="issue-panel-sunken-cell">
                <span className="sunken-cell-label">Voltage &amp; Thermal Band</span>
                <span className="sunken-cell-val tabular-telemetry">
                  {(envelope.minVoltageMv / 1_000_000).toFixed(2)}–
                  {(envelope.maxVoltageMv / 1_000_000).toFixed(2)} kV ·{' '}
                  {(envelope.minTempCentiC / 100).toFixed(1)}..
                  {(envelope.maxTempCentiC / 100).toFixed(1)} °C
                </span>
              </div>
            </div>

            <div className="issue-panel-actions-bar">
              <button
                type="button"
                data-testid="cta-quick-bind-issue"
                className="btn btn-primary"
                onClick={() => void handleQuickBind()}
                disabled={binding}
              >
                {binding
                  ? `Binding ${normalizedKey}...`
                  : `1-Click Bind ${normalizedKey} to Active Operating Envelope`}
              </button>
              <button
                type="button"
                data-testid="issue-panel-configure-load"
                className="btn btn-compact"
                onClick={() => onConfigureLoad?.(normalizedKey)}
                disabled={binding}
              >
                Configure Load
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const peerWos = workOrders.filter((w) => w.issueKey !== boundWo.issueKey);
  const evaluation = evaluateWorkOrderInterlock({
    workOrder: boundWo,
    envelope,
    assets,
    peerWorkOrders: peerWos,
  });

  const isClear = boundWo.verdict === 'CLEAR_TO_ENERGIZE';
  const plannedA = boundWo.plannedCurrentMa / 1000;
  const maxA = Math.max(0.1, envelope.maxCurrentMa / 1000);
  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const worstHighA = plannedA * (1 + tolRatio);
  const currentRatioPct = (worstHighA / maxA) * 100;
  const isCurrentBreach =
    boundWo.reasons.includes('ENVELOPE_CURRENT_BREACH') || currentRatioPct > 100;
  const rawHeadroomPct = ((maxA - worstHighA) / maxA) * 100;
  const effectiveHeadroomPct = isCurrentBreach ? Math.min(0, rawHeadroomPct) : rawHeadroomPct;
  const headroomPctLabel = `${!isCurrentBreach && effectiveHeadroomPct >= 0 ? '+' : ''}${
    isCurrentBreach && Object.is(Number(effectiveHeadroomPct.toFixed(1)), 0)
      ? '-0.0'
      : effectiveHeadroomPct.toFixed(1)
  }%`;
  const effectiveHeadroomA = isCurrentBreach
    ? Math.min(0, evaluation.headroom.currentHeadroomMa / 1000)
    : evaluation.headroom.currentHeadroomMa / 1000;
  const headroomALabel = `${!isCurrentBreach && effectiveHeadroomA >= 0 ? '+' : ''}${
    isCurrentBreach && Object.is(Number(effectiveHeadroomA.toFixed(1)), 0)
      ? '-0.0'
      : effectiveHeadroomA.toFixed(1)
  } A`;
  const clampedFillW = Math.max(
    8,
    Math.min(400, Math.round((Math.min(currentRatioPct, 130) / 130) * 400))
  );
  const limitMarkerX = Math.round((100 / 130) * 400);

  return (
    <section
      data-testid={`bound-issue-card-${boundWo.issueKey}`}
      className="scada-panel"
      aria-labelledby="bound-issue-heading"
    >
      <div className="issue-panel-framed">
        {/* 4px Semantic Left Severity Rail */}
        <svg
          className="issue-panel-rail-svg"
          viewBox="0 0 4 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <rect width="4" height="100" rx="2" fill={verdictRailColor(boundWo.verdict)} />
        </svg>

        <div className="issue-panel-inner">
          <div className="panel-header">
            <div className="panel-title-group">
              <h1 id="bound-issue-heading" className="issue-panel-title">
                {boundWo.issueKey} Safety Interlock
              </h1>
            </div>
            <code
              data-testid={`verdict-${boundWo.issueKey}`}
              className={`verdict-badge tabular-telemetry ${verdictBadgeClass(boundWo.verdict)}`}
            >
              {boundWo.verdict}
            </code>
          </div>

          <div className="scada-topbar-row">
            <p>
              <strong>{boundWo.summary}</strong>
            </p>
            <div className="wo-actions">
              <span className="meta-pill tabular-telemetry">
                {envelope.siteCode} · SOP v{boundWo.boundSopVersion}/v{envelope.sopVersion}
              </span>
              {!boundWo.isVirtual && siteUrl ? (
                <a
                  href={`${siteUrl}/browse/${boundWo.issueKey}`}
                  target="_top"
                  rel="noreferrer"
                  className="jira-link"
                >
                  Open {boundWo.issueKey} <ExternalLink size={12} aria-hidden="true" />
                </a>
              ) : !boundWo.isVirtual ? (
                <span className="meta-pill tabular-telemetry">
                  Jira Issue {boundWo.issueKey}
                </span>
              ) : (
                <span
                  data-testid={`virtual-badge-${boundWo.issueKey}`}
                  className="meta-pill tabular-telemetry"
                >
                  Forge SQL Seed
                </span>
              )}
              <button
                type="button"
                data-testid="issue-panel-configure-load"
                className="btn btn-compact"
                onClick={() => onConfigureLoad?.(boundWo.issueKey)}
              >
                Configure Load
              </button>
            </div>
          </div>

          {/* Visual Phase Load Meter Bar */}
          <div className="issue-load-meter">
            <div className="slider-header tabular-telemetry">
              <span>Phase Current Utilization</span>
              <span>
                <strong>
                  {plannedA.toFixed(1)} A ({worstHighA.toFixed(1)} A ±{envelope.sensorTolerancePct}%) vs{' '}
                  {maxA.toFixed(1)} A SOP Max — {currentRatioPct.toFixed(1)}%
                </strong>
              </span>
            </div>
            <svg className="gauge-band-svg" viewBox="0 0 400 10" aria-hidden="true">
              <rect x="0" y="2" width="400" height="6" rx="3" fill="var(--ds-surface)" />
              <rect
                data-testid="issue-load-gauge-fill"
                x="0"
                y="2"
                width={clampedFillW}
                height="6"
                rx="3"
                fill={
                  isCurrentBreach
                    ? 'var(--ds-background-danger-bold)'
                    : 'var(--ds-background-success-bold)'
                }
              />
              <line
                x1={limitMarkerX}
                y1="0"
                x2={limitMarkerX}
                y2="10"
                stroke="var(--ilock-border-danger)"
                strokeWidth="2"
              />
            </svg>
          </div>

          {/* Crisp 2x2 Recessed Sunken-Cell Telemetry Grid */}
          <div className="issue-panel-sunken-grid">
            <div className="issue-panel-sunken-cell">
              <span className="sunken-cell-label">Worst-Case Headroom</span>
              <span className="sunken-cell-val tabular-telemetry">
                {headroomALabel} ({headroomPctLabel} · ±{envelope.sensorTolerancePct}% tol)
              </span>
            </div>

            <div className="issue-panel-sunken-cell">
              <span className="sunken-cell-label">Voltage &amp; Kelvin Thermal</span>
              <span className="sunken-cell-val tabular-telemetry">
                {(boundWo.plannedVoltageMv / 1_000_000).toFixed(2)} kV ·{' '}
                {(boundWo.plannedTempCentiC / 100).toFixed(1)} °C (±
                {(evaluation.headroom.deltaTempCentiC / 100).toFixed(2)} °C)
              </span>
            </div>

            <div className="issue-panel-sunken-cell">
              <span className="sunken-cell-label">Switching Window</span>
              <span className="sunken-cell-val tabular-telemetry">
                {new Date(boundWo.windowStartUtc).toISOString().slice(11, 16)}Z –{' '}
                {new Date(boundWo.windowEndUtc).toISOString().slice(11, 16)}Z
              </span>
            </div>

            <div className="issue-panel-sunken-cell">
              <span className="sunken-cell-label">PTW Clearance Status</span>
              <span className="sunken-cell-val tabular-telemetry">
                {boundWo.permitCertId
                  ? boundWo.permitCertId
                  : evaluation.promptInjectionDetected
                    ? 'Prompt-Injection Lock Active'
                    : isClear && !evaluation.promptInjectionDetected
                      ? 'Authorized for Official PTW'
                      : 'Interlock Gate Active'}
              </span>
            </div>
          </div>

          {/* Scannable Safety Check List with Diagnostic Icons */}
          <ul className="issue-checklist" aria-label="Deterministic safety checks">
            {evaluation.violations.length > 0 ? (
              evaluation.violations.map((v, idx) => (
                <li key={`${v.code}-${idx}`} className="issue-check-row">
                  {v.severity === 'HOLD' ? (
                    <AlertCircle size={13} color="var(--ds-background-warning-bold)" aria-hidden="true" />
                  ) : (
                    <XCircle size={13} color="var(--ds-background-danger-bold)" aria-hidden="true" />
                  )}
                  <span>
                    {v.code === 'ENVELOPE_CURRENT_BREACH'
                      ? `Phase current exceeds sensor-derated SOP limit — ${v.message}`
                      : v.code === 'ENVELOPE_VOLTAGE_BREACH'
                        ? `Voltage limit breach — ${v.message}`
                        : v.code === 'ENVELOPE_THERMAL_HIGH_BREACH' ||
                            v.code === 'ENVELOPE_THERMAL_LOW_BREACH'
                          ? `Thermal limit breach — ${v.message}`
                          : v.message}
                  </span>
                </li>
              ))
            ) : isCurrentBreach ? (
              <li className="issue-check-row">
                <XCircle size={13} color="var(--ds-background-danger-bold)" aria-hidden="true" />
                <span>
                  Phase current exceeds sensor-derated SOP limit ({worstHighA.toFixed(1)} A incl. ±
                  {envelope.sensorTolerancePct}% tol vs {maxA.toFixed(1)} A SOP ceiling).
                </span>
              </li>
            ) : (
              <li className="issue-check-row">
                <CheckCircle2 size={13} color="var(--ds-background-success-bold)" aria-hidden="true" />
                <span>
                  LOTO isolation, instrument calibration, and operating envelope bounds verified
                  clear.
                </span>
              </li>
            )}
            {evaluation.promptInjectionDetected && evaluation.promptInjectionAuditNote ? (
              <li key="PROMPT_INJECTION_BLOCKED" className="issue-check-row">
                <AlertCircle size={13} color="var(--ds-background-danger-bold)" aria-hidden="true" />
                <span>
                  <strong>Prompt-Injection Override Blocked:</strong>{' '}
                  {evaluation.promptInjectionAuditNote}
                </span>
              </li>
            ) : null}
          </ul>

          <div className="issue-panel-actions-bar">
            <button
              type="button"
              data-testid="ask-rovo-btn"
              className="btn"
              onClick={() => void onAskRovo(boundWo)}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span data-testid={`ask-rovo-btn-${boundWo.issueKey}`}>
                Ask Rovo Safety Advisor ({boundWo.issueKey})
              </span>
            </button>

            <button
              type="button"
              data-testid="issue-panel-primary-cta"
              className={`btn ${isClear ? 'btn-primary' : 'btn-danger'}`}
              onClick={() => onOpenPtwDrawer(boundWo)}
            >
              <ShieldCheck size={14} aria-hidden="true" />
              <span data-testid={`open-ptw-drawer-${boundWo.issueKey}`}>
                {isClear ? 'Issue / View Official PTW' : 'Remediate Conflict & Unlock PTW'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
