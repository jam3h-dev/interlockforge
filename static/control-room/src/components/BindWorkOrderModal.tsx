import React, { useEffect, useState } from 'react';
import type { SopEnvelope, WorkOrderInterlock } from '../../../../src/sql/rowMappers';

const DEFAULT_WORK_ORDER_SUMMARY = 'Feeder relay tap inspection & secondary injection test';

export interface BindWorkOrderInputPayload {
  issueKey: string;
  envelopeId: string;
  summary: string;
  plannedCurrentA: number;
  plannedVoltageKv: number;
  plannedTempC: number;
}

export interface BindWorkOrderModalProps {
  isOpen: boolean;
  initialIssueKey?: string;
  envelope: SopEnvelope;
  existingWorkOrder?: WorkOrderInterlock | null;
  onClose: () => void;
  onBindWorkOrder: (payload: BindWorkOrderInputPayload) => Promise<void>;
}

export function BindWorkOrderModal({
  isOpen,
  initialIssueKey,
  envelope,
  existingWorkOrder,
  onClose,
  onBindWorkOrder,
}: BindWorkOrderModalProps): React.ReactElement | null {
  const safeDefaultCurrentA = Math.max(
    1,
    Math.round((envelope.maxCurrentMa / 1000) * 0.72)
  ).toString();
  const midpointKv = ((envelope.minVoltageMv + envelope.maxVoltageMv) / 2 / 1_000_000).toFixed(2);
  const safeDefaultTempC = ((envelope.minTempCentiC + envelope.maxTempCentiC) / 2 / 100).toFixed(1);

  const [issueKey, setIssueKey] = useState(() =>
    initialIssueKey && initialIssueKey.trim().length > 0 ? initialIssueKey.trim() : 'OPS-404'
  );
  const [summary, setSummary] = useState(DEFAULT_WORK_ORDER_SUMMARY);
  const [plannedCurrentA, setPlannedCurrentA] = useState(safeDefaultCurrentA);
  const [plannedVoltageKv, setPlannedVoltageKv] = useState(midpointKv);
  const [plannedTempC, setPlannedTempC] = useState(safeDefaultTempC);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setPlannedCurrentA(safeDefaultCurrentA);
    setPlannedVoltageKv(midpointKv);
    setPlannedTempC(safeDefaultTempC);
  }, [envelope.envelopeId, safeDefaultCurrentA, midpointKv, safeDefaultTempC]);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage(null);
    if (initialIssueKey && initialIssueKey.trim().length > 0) {
      setIssueKey(initialIssueKey.trim());
    }
    const normalizedInitialKey = (initialIssueKey ?? '').trim().toUpperCase();
    if (
      normalizedInitialKey.length > 0 &&
      existingWorkOrder &&
      existingWorkOrder.envelopeId === envelope.envelopeId &&
      existingWorkOrder.issueKey.toUpperCase() === normalizedInitialKey
    ) {
      setSummary(existingWorkOrder.summary || DEFAULT_WORK_ORDER_SUMMARY);
      setPlannedCurrentA(
        String(Number((existingWorkOrder.plannedCurrentMa / 1000).toFixed(3)))
      );
      setPlannedVoltageKv((existingWorkOrder.plannedVoltageMv / 1_000_000).toFixed(2));
      setPlannedTempC((existingWorkOrder.plannedTempCentiC / 100).toFixed(1));
    } else {
      setSummary(DEFAULT_WORK_ORDER_SUMMARY);
      setPlannedCurrentA(safeDefaultCurrentA);
      setPlannedVoltageKv(midpointKv);
      setPlannedTempC(safeDefaultTempC);
    }
  }, [isOpen, initialIssueKey]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEscape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setErrorMessage(null);

    const normalizedKey = issueKey.trim().toUpperCase();
    const currentNum = Number(plannedCurrentA);
    const voltageNum = Number(plannedVoltageKv);
    const tempNum = Number(plannedTempC);

    if (!normalizedKey) {
      setErrorMessage('Provide a Jira work order key such as OPS-404.');
      return;
    }
    if (!Number.isFinite(currentNum) || currentNum < 0) {
      setErrorMessage('Enter a non-negative planned current in Amperes.');
      return;
    }

    setSubmitting(true);
    try {
      await onBindWorkOrder({
        issueKey: normalizedKey,
        envelopeId: envelope.envelopeId,
        summary: summary.trim() || `Bound work order ${normalizedKey}`,
        plannedCurrentA: currentNum,
        plannedVoltageKv: Number.isFinite(voltageNum) ? voltageNum : Number(midpointKv),
        plannedTempC: Number.isFinite(tempNum) ? tempNum : Number(safeDefaultTempC),
      });
      onClose();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to bind Jira work order to safety envelope.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bind-wo-dialog-title"
      >
        <div className="panel-header">
          <h2 id="bind-wo-dialog-title" className="panel-title">
            Bind Jira Work Order to {envelope.siteCode}
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <p className="telemetry-sub">
          Evaluates physical current, voltage, and thermal uncertainty deterministically against SOP v
          {envelope.sopVersion} ({(envelope.maxCurrentMa / 1000).toFixed(1)} A max).
        </p>

        {errorMessage ? (
          <div className="status-banner status-banner-danger" role="alert">
            {errorMessage}
          </div>
        ) : null}

        <form className="field-group" onSubmit={handleSubmit}>
          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="bind-issue-key-input">
                Jira Issue Key
              </label>
              <input
                id="bind-issue-key-input"
                data-testid="bind-issue-key"
                className="field-input tabular-telemetry"
                type="text"
                value={issueKey}
                onChange={(e) => setIssueKey(e.target.value)}
                placeholder="OPS-404"
                required
              />
            </div>

            <div className="field-item">
              <label className="field-label" htmlFor="bind-current-a-input">
                Planned Current (A)
              </label>
              <input
                id="bind-current-a-input"
                data-testid="bind-current-a"
                className="field-input tabular-telemetry"
                type="number"
                step="0.1"
                min="0"
                value={plannedCurrentA}
                onChange={(e) => setPlannedCurrentA(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field-item">
            <label className="field-label" htmlFor="bind-summary-input">
              Work Order Summary
            </label>
            <input
              id="bind-summary-input"
              data-testid="bind-summary"
              className="field-input"
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              required
            />
          </div>

          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="bind-voltage-kv-input">
                Planned Voltage (kV)
              </label>
              <input
                id="bind-voltage-kv-input"
                className="field-input tabular-telemetry"
                type="number"
                step="0.01"
                min="0"
                value={plannedVoltageKv}
                onChange={(e) => setPlannedVoltageKv(e.target.value)}
                required
              />
            </div>

            <div className="field-item">
              <label className="field-label" htmlFor="bind-temp-c-input">
                Planned Temperature (°C)
              </label>
              <input
                id="bind-temp-c-input"
                className="field-input tabular-telemetry"
                type="number"
                step="0.5"
                value={plannedTempC}
                onChange={(e) => setPlannedTempC(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              data-testid="bind-submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? 'Binding Ticket...' : 'Bind Work Order'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
