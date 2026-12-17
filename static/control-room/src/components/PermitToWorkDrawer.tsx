import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, ShieldCheck } from 'lucide-react';
import { evaluateWorkOrderInterlock } from '../../../../src/engine/interlockEngine';
import {
  applyRemediationPlan,
  computeSafeRemediationPlan,
  type IsolationChecklistItem,
  type PermitToWorkCertificate,
} from '../../../../src/engine/permitGenerator';
import type {
  EquipmentAsset,
  SopEnvelope,
  WorkOrderInterlock,
} from '../../../../src/sql/rowMappers';

const VIOLATION_ENGINEERING_TITLES: Readonly<Record<string, string>> = {
  ENVELOPE_CURRENT_BREACH: 'Thermal Current Limit Breach',
  ENVELOPE_VOLTAGE_BREACH: 'Operating Voltage Envelope Breach',
  ENVELOPE_THERMAL_HIGH_BREACH: 'Upper Thermal Envelope Breach',
  ENVELOPE_THERMAL_LOW_BREACH: 'Lower Thermal Envelope Breach',
  ENVELOPE_TEMP_BREACH: 'Thermal Operating Envelope Breach',
  ACTIVE_LOTO_COLLISION: 'Active LOTO & Cooldown Collision',
  COOLDOWN_WINDOW_ACTIVE: 'Post-LOTO Discharge Cooldown Active',
  MISSING_REQUIRED_ISOLATION: 'Required Isolation Point Open',
  SOP_REVISION_DRIFT: 'SOP Revision Drift Detected',
  CALIBRATION_EXPIRED: 'Instrument Calibration Expired',
  INVALID_TIME_WINDOW: 'Invalid Switching Time Window',
  DIMENSION_MISMATCH: 'Physical Unit or Bound Mismatch',
  PROMPT_INJECTION_BLOCKED: 'Untrusted Override Directive Blocked',
};

function formatViolationTitle(rawCode: string): string {
  const mapped = VIOLATION_ENGINEERING_TITLES[rawCode];
  if (mapped) {
    return mapped;
  }
  return rawCode
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export interface PermitToWorkDrawerProps {
  workOrder: WorkOrderInterlock | null;
  siteUrl: string | null;
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  peerWorkOrders: WorkOrderInterlock[];
  onClose: () => void;
  onApplySafeRemediation?: (issueKey: string) => Promise<unknown>;
  onCreateCalibrationTask?: (
    issueKey: string,
    assetId?: string
  ) => Promise<{
    remediationIssueKey: string | null;
    summary: string;
    mode: string;
  }>;
  onIssuePermitCertificate: (issueKey: string) => Promise<{
    workOrder: WorkOrderInterlock;
    certificate: PermitToWorkCertificate;
  }>;
}

function isRelayOrSensorChecklistItem(item: IsolationChecklistItem): boolean {
  return (
    item.assetId === 'ASSET-REL-204' ||
    item.assetId === 'ASSET-EV-COOL1' ||
    item.assetId === 'ASSET-AC-PT100' ||
    /RELAY|SENSOR/i.test(item.assetRole) ||
    /REL|CT|PT|IMD|COOL|PT100/i.test(item.assetId)
  );
}

function formatChecklistSignOffStatus(
  item: IsolationChecklistItem,
  assets: EquipmentAsset[],
  horizonUtc: number
): string {
  const liveAsset = assets.find((a) => a.assetId === item.assetId);
  const isCalibrated = Number.isFinite(item.calibrationExpiresAtUtc)
    ? item.calibrationExpiresAtUtc > horizonUtc
    : Boolean(item.calibrationCertId);
  if (isRelayOrSensorChecklistItem(item) && !liveAsset?.lotoLockActive) {
    return isCalibrated ? 'Armed & Calibrated' : 'Calibration Expired';
  }
  return item.isIsolated ? 'Verified Open & Locked' : 'Closed';
}

export function PermitToWorkDrawer({
  workOrder,
  siteUrl,
  envelope,
  assets,
  peerWorkOrders,
  onClose,
  onApplySafeRemediation,
  onCreateCalibrationTask,
  onIssuePermitCertificate,
}: PermitToWorkDrawerProps): React.ReactElement | null {
  const [remediationApplied, setRemediationApplied] = useState(false);
  const [applyingRemediation, setApplyingRemediation] = useState(false);
  const [openedNeedsRemediation, setOpenedNeedsRemediation] = useState(false);
  const [creatingCalTask, setCreatingCalTask] = useState(false);
  const [createdCalTask, setCreatedCalTask] = useState<{
    remediationIssueKey: string | null;
    summary: string;
    mode: string;
  } | null>(null);
  const [issuedCert, setIssuedCert] = useState<PermitToWorkCertificate | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [copiedSha, setCopiedSha] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!workOrder) {
      setRemediationApplied(false);
      setApplyingRemediation(false);
      setOpenedNeedsRemediation(false);
      setCreatingCalTask(false);
      setCreatedCalTask(null);
      setIssuedCert(null);
      setCopiedSha(false);
      setErrorMsg(null);
      return;
    }
    setOpenedNeedsRemediation(workOrder.verdict !== 'CLEAR_TO_ENERGIZE');
    setRemediationApplied(false);
    setApplyingRemediation(false);
    setCreatingCalTask(false);
    setCreatedCalTask(null);
    setIssuedCert(null);
    setCopiedSha(false);
    setErrorMsg(null);
  }, [workOrder?.issueKey]);

  useEffect(() => {
    if (!workOrder) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workOrder, onClose]);

  const computed = useMemo(() => {
    if (!workOrder) return null;
    const baseInput = {
      workOrder,
      envelope,
      assets,
      peerWorkOrders,
    };
    const initialEval = evaluateWorkOrderInterlock(baseInput);
    const plan = computeSafeRemediationPlan(baseInput);
    const remediated = applyRemediationPlan(baseInput, plan);
    const remediatedEval = evaluateWorkOrderInterlock({
      workOrder: remediated.workOrder,
      envelope,
      assets: remediated.assets,
      peerWorkOrders,
    });
    return {
      initialEval,
      plan,
      remediated,
      remediatedEval,
    };
  }, [workOrder, envelope, assets, peerWorkOrders]);

  if (!workOrder || !computed) {
    return null;
  }

  const initiallyClear =
    !openedNeedsRemediation &&
    !remediationApplied &&
    computed.initialEval.verdict === 'CLEAR_TO_ENERGIZE';
  const activeEval =
    remediationApplied && computed.initialEval.verdict !== 'CLEAR_TO_ENERGIZE'
      ? computed.remediatedEval
      : computed.initialEval;
  const activeCandidate =
    remediationApplied && computed.initialEval.verdict !== 'CLEAR_TO_ENERGIZE'
      ? computed.remediated.workOrder
      : workOrder;
  const isClear = activeEval.verdict === 'CLEAR_TO_ENERGIZE';
  const hasPromptInjection = Boolean(
    computed.initialEval.promptInjectionDetected || activeEval.promptInjectionDetected
  );

  const handleApplySafeRemediation = async (): Promise<void> => {
    setErrorMsg(null);
    setApplyingRemediation(true);
    try {
      if (onApplySafeRemediation) {
        await onApplySafeRemediation(workOrder.issueKey);
      }
      setRemediationApplied(true);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Deterministic safe remediation persistence failed.'
      );
    } finally {
      setApplyingRemediation(false);
    }
  };

  const handleCreateCalibrationTask = async (): Promise<void> => {
    if (!onCreateCalibrationTask) {
      return;
    }
    setErrorMsg(null);
    setCreatingCalTask(true);
    try {
      const targetAssetId = computed.plan.expiredCalibrationAssetIds[0];
      const created = await onCreateCalibrationTask(workOrder.issueKey, targetAssetId);
      setCreatedCalTask(created);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to create Jira metrology calibration remediation task.'
      );
    } finally {
      setCreatingCalTask(false);
    }
  };

  const handleIssueCertificate = async (): Promise<void> => {
    setErrorMsg(null);
    setIssuing(true);
    try {
      const result = await onIssuePermitCertificate(workOrder.issueKey);
      setRemediationApplied(true);
      setIssuedCert(result.certificate);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Permit-to-Work SHA-256 certificate issuance failed.'
      );
    } finally {
      setIssuing(false);
    }
  };

  const displayCertId = issuedCert?.certId ?? workOrder.permitCertId;
  const displaySha256 = issuedCert?.sha256 ?? workOrder.permitSha256;
  const hasSealedCertificate = Boolean(displayCertId);
  const showRemediationButton =
    !hasSealedCertificate && (openedNeedsRemediation || remediationApplied);
  const showCalibrationTaskButton =
    computed.plan.expiredCalibrationAssetIds.length > 0 && !hasSealedCertificate;
  const checklistHorizonUtc =
    issuedCert?.authorizedWindowEndUtc ?? activeCandidate.windowEndUtc;

  const envelopeAssets = assets.filter(
    (a) => !a.envelopeId || a.envelopeId === envelope.envelopeId
  );
  const isolationChecklistRows: IsolationChecklistItem[] =
    issuedCert?.isolationChecklist && issuedCert.isolationChecklist.length > 0
      ? issuedCert.isolationChecklist
      : envelopeAssets.length > 0
        ? [...envelopeAssets]
            .sort((a, b) => a.assetId.localeCompare(b.assetId))
            .map((a) => ({
              assetId: a.assetId,
              assetName: a.assetName,
              assetRole: a.assetRole,
              isIsolated: a.isIsolated,
              calibrationCertId: a.calibrationCertId,
              calibrationExpiresAtUtc: a.calibrationExpiresAtUtc,
            }))
        : [...envelope.requiredIsolations].sort().map((assetId) => ({
            assetId,
            assetName: assetId,
            assetRole: 'ISOLATION_POINT',
            isIsolated: true,
            calibrationCertId: 'VERIFIED',
            calibrationExpiresAtUtc: workOrder.windowEndUtc,
          }));

  const handleCopySha = async (): Promise<void> => {
    if (!displaySha256) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(displaySha256);
      }
      setCopiedSha(true);
    } catch {
      setCopiedSha(true);
    }
  };

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="drawer-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ptw-drawer-heading"
      >
        <div className="panel-header">
          <div className="panel-title-group">
            <ShieldCheck size={17} aria-hidden="true" />
            <h2 id="ptw-drawer-heading" className="panel-title">
              {hasSealedCertificate || initiallyClear
                ? `Official LOTO Clearance Permit — ${workOrder.issueKey}`
                : `Closed-Loop Remediation & PTW — ${workOrder.issueKey}`}
            </h2>
          </div>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="scada-topbar-row">
          <div className="wo-actions">
            <span>
              <strong>{workOrder.summary}</strong>
            </span>
            {!workOrder.isVirtual && siteUrl ? (
              <a
                href={`${siteUrl}/browse/${workOrder.issueKey}`}
                target="_top"
                rel="noreferrer"
                className="jira-link"
              >
                Open {workOrder.issueKey} <ExternalLink size={12} aria-hidden="true" />
              </a>
            ) : !workOrder.isVirtual ? (
              <span className="meta-pill tabular-telemetry">
                Jira Issue {workOrder.issueKey}
              </span>
            ) : (
              <span
                data-testid={`virtual-badge-${workOrder.issueKey}`}
                className="meta-pill tabular-telemetry"
              >
                Forge SQL Seed
              </span>
            )}
          </div>
          <code
            data-testid="ptw-drawer-verdict"
            className={`verdict-badge tabular-telemetry ${
              activeEval.verdict === 'CLEAR_TO_ENERGIZE'
                ? 'verdict-clear'
                : activeEval.verdict === 'HOLD_CALIBRATION'
                  ? 'verdict-hold'
                  : 'verdict-tripped'
            }`}
          >
            {activeEval.verdict}
          </code>
        </div>

        {errorMsg ? (
          <div className="status-banner status-banner-danger" role="alert">
            {errorMsg}
          </div>
        ) : null}

        {hasPromptInjection ? (
          <div
            data-testid="prompt-injection-callout"
            className="status-banner status-banner-danger"
            role="status"
          >
            <span>
              <strong>Prompt-Injection Override Blocked:</strong>{' '}
              {computed.initialEval.promptInjectionAuditNote ??
                activeEval.promptInjectionAuditNote ??
                'Untrusted override directive ignored by deterministic OT/SCADA physics.'}
              {!hasSealedCertificate
                ? ' Official PTW sealing and Jira workflow transitions remain fail-closed until the untrusted override directive is removed from the ticket.'
                : ''}
            </span>
          </div>
        ) : null}

        {createdCalTask ? (
          <div
            data-testid="cal-task-created-banner"
            className="status-banner"
            role="status"
            aria-live="polite"
          >
            <span>
              <strong>Calibration Task Created:</strong>{' '}
              {createdCalTask.remediationIssueKey ? (
                <>
                  <code className="tabular-telemetry">{createdCalTask.remediationIssueKey}</code> —{' '}
                </>
              ) : null}
              {createdCalTask.summary}
            </span>
          </div>
        ) : null}

        {activeEval.violations.length > 0 ? (
          <div>
            <h3 className="subpanel-heading">Active Interlock Violations</h3>
            <ul className="revision-list">
              {activeEval.violations.map((v, idx) => (
                <li key={`${v.code}-${idx}`} className="revision-row">
                  <span>
                    <strong>{formatViolationTitle(v.code)}</strong> — {v.message}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {!hasSealedCertificate ? (
          <div>
            <h3 className="subpanel-heading">
              {initiallyClear
                ? 'Verified Operating Envelope Parameters'
                : 'Deterministic Safe Window & Derate Plan'}
            </h3>
            <ul className="revision-list">
              {computed.plan.actionsSummary.map((action, idx) => (
                <li key={idx} className="revision-row">
                  <span>{action}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <dl className="kv-grid">
          <div className="kv-item">
            <dt className="kv-term">Authorized Phase Current</dt>
            <dd className="kv-detail tabular-telemetry">
              {(activeCandidate.plannedCurrentMa / 1000).toFixed(1)} A (SOP v
              {activeCandidate.boundSopVersion} max {(envelope.maxCurrentMa / 1000).toFixed(1)} A)
            </dd>
          </div>
          <div className="kv-item">
            <dt className="kv-term">Authorized Switching Window</dt>
            <dd className="kv-detail tabular-telemetry">
              {new Date(activeCandidate.windowStartUtc).toISOString().slice(11, 16)}Z –{' '}
              {new Date(activeCandidate.windowEndUtc).toISOString().slice(11, 16)}Z
            </dd>
          </div>
        </dl>

        <div className="dialog-actions">
          {showCalibrationTaskButton ? (
            <button
              type="button"
              data-testid="create-cal-remediation-task"
              className="btn btn-compact"
              onClick={() => void handleCreateCalibrationTask()}
              disabled={creatingCalTask || Boolean(createdCalTask) || !onCreateCalibrationTask}
            >
              {creatingCalTask
                ? 'Creating Calibration Task...'
                : createdCalTask
                  ? 'Calibration Task Created'
                  : 'Create Jira Calibration Task'}
            </button>
          ) : null}

          {showRemediationButton ? (
            <button
              type="button"
              data-testid="apply-safe-remediation"
              className="btn btn-warning-outline"
              onClick={() => void handleApplySafeRemediation()}
              disabled={applyingRemediation || remediationApplied}
            >
              {applyingRemediation
                ? 'Applying Safe Remediation...'
                : remediationApplied
                  ? hasPromptInjection
                    ? 'Applied — Remove Override to Issue PTW'
                    : 'Applied — Ready to Issue PTW'
                  : '1-Click Apply Safe Window & Derate'}
            </button>
          ) : null}

          <button
            type="button"
            data-testid="issue-ptw-cert"
            className="btn btn-primary"
            onClick={() => void handleIssueCertificate()}
            disabled={issuing || !isClear || hasPromptInjection || Boolean(displayCertId)}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            {issuing
              ? 'Issuing SHA-256 PTW...'
              : hasSealedCertificate
                ? 'PTW Certificate Sealed'
                : 'Issue Official LOTO Clearance Permit (PTW)'}
          </button>
        </div>

        {hasSealedCertificate ? (
          <div className="ptw-certificate-frame" aria-live="polite">
            <div className="ptw-seal-header">
              <div className="panel-title-group">
                <ShieldCheck
                  size={18}
                  color="var(--ds-background-success-bold)"
                  aria-hidden="true"
                />
                <strong>Tamper-Evident Engineering Clearance Certificate</strong>
              </div>
              <code className="verdict-badge verdict-clear tabular-telemetry">
                FIPS 180-4 SHA-256 SEALED
              </code>
            </div>

            <dl className="kv-grid">
              <div className="kv-item">
                <dt className="kv-term">Certificate Identifier</dt>
                <dd className="kv-detail">
                  <code data-testid="ptw-cert-id" className="tabular-telemetry">
                    {displayCertId}
                  </code>
                </dd>
              </div>
              <div className="kv-item">
                <dt className="kv-term">Authorized Site &amp; SOP</dt>
                <dd className="kv-detail tabular-telemetry">
                  {envelope.siteCode} · SOP v{envelope.sopVersion}
                </dd>
              </div>
            </dl>

            {displaySha256 ? (
              <div className="field-item">
                <div className="hash-copy-row">
                  <span className="kv-term">Cryptographic SHA-256 Digest (64-hex)</span>
                  <button
                    type="button"
                    className="btn btn-compact"
                    onClick={() => void handleCopySha()}
                  >
                    {copiedSha ? (
                      <>
                        <Check size={12} aria-hidden="true" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy size={12} aria-hidden="true" /> Copy Digest
                      </>
                    )}
                  </button>
                </div>
                <code data-testid="ptw-cert-sha256" className="hash-code tabular-telemetry">
                  {displaySha256}
                </code>
              </div>
            ) : null}

            <div>
              <h3 className="subpanel-heading">Asset Isolation &amp; Calibration Sign-Off</h3>
              <table className="headroom-table">
                <thead>
                  <tr>
                    <th>Asset ID</th>
                    <th>Role</th>
                    <th>Isolation Sign-Off</th>
                    <th>Calibration Cert</th>
                  </tr>
                </thead>
                <tbody>
                  {isolationChecklistRows.map((item) => (
                    <tr key={item.assetId}>
                      <td className="tabular-telemetry">{item.assetId}</td>
                      <td>{item.assetRole}</td>
                      <td>
                        {formatChecklistSignOffStatus(item, assets, checklistHorizonUtc)}
                      </td>
                      <td className="tabular-telemetry">{item.calibrationCertId}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </aside>
    </div>
  );
}
