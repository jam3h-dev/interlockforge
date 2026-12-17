import React, { useEffect, useState } from 'react';
import { Database } from 'lucide-react';
import type { SopEnvelope, SopRevision } from '../../../../src/sql/rowMappers';

export interface CustomEnvelopeFormPayload {
  siteCode: string;
  title: string;
  maxCurrentA: number;
  minVoltageKv: number;
  maxVoltageKv: number;
  minTempC: number;
  maxTempC: number;
  sensorTolerancePct: number;
  cooldownMinutes: number;
  requiredIsolationsCsv: string;
  confluencePageId?: string;
}

export interface CustomEnvelopeModalProps {
  isOpen: boolean;
  envelope: SopEnvelope;
  onClose: () => void;
  onCreateCustomEnvelope: (payload: CustomEnvelopeFormPayload) => Promise<void>;
}

const DEFAULT_CUSTOM_ISOLATIONS_CSV = 'ASSET-CUST-CB09, ASSET-CUST-ES09';

function resolveInitialCustomIsolationsCsv(envelope: SopEnvelope): string {
  return envelope.industryPreset === 'CUSTOM' && envelope.requiredIsolations.length > 0
    ? envelope.requiredIsolations.join(', ')
    : DEFAULT_CUSTOM_ISOLATIONS_CSV;
}

export function CustomEnvelopeModal({
  isOpen,
  envelope,
  onClose,
  onCreateCustomEnvelope,
}: CustomEnvelopeModalProps): React.ReactElement | null {
  const [siteCode, setSiteCode] = useState('BAY-CUSTOM-09');
  const [title, setTitle] = useState('Custom HV Testing Envelope B-09');
  const [maxCurrentA, setMaxCurrentA] = useState('260');
  const [minVoltageKv, setMinVoltageKv] = useState('20.5');
  const [maxVoltageKv, setMaxVoltageKv] = useState('23.1');
  const [minTempC, setMinTempC] = useState('-10');
  const [maxTempC, setMaxTempC] = useState('65');
  const [sensorTolerancePct, setSensorTolerancePct] = useState('2.0');
  const [cooldownMinutes, setCooldownMinutes] = useState('15');
  const [requiredIsolationsCsv, setRequiredIsolationsCsv] = useState(() =>
    resolveInitialCustomIsolationsCsv(envelope)
  );
  const [confluencePageId, setConfluencePageId] = useState(
    envelope.industryPreset === 'CUSTOM' ? (envelope.confluencePageId ?? '') : ''
  );
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setRequiredIsolationsCsv(resolveInitialCustomIsolationsCsv(envelope));
    setConfluencePageId(
      envelope.industryPreset === 'CUSTOM' ? (envelope.confluencePageId ?? '') : ''
    );
    setFormError(null);
  }, [
    isOpen,
    envelope.envelopeId,
    envelope.industryPreset,
    envelope.requiredIsolations,
    envelope.confluencePageId,
  ]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    const parsedMaxCurrent = Number(maxCurrentA);
    const parsedMinKv = Number(minVoltageKv);
    const parsedMaxKv = Number(maxVoltageKv);
    const parsedMinTemp = Number(minTempC);
    const parsedMaxTemp = Number(maxTempC);
    const parsedTol = Number(sensorTolerancePct);
    const parsedCooldown = Number(cooldownMinutes);
    const trimmedPageId = confluencePageId.trim();

    if (trimmedPageId.length > 0 && !/^\d+$/.test(trimmedPageId)) {
      setFormError(
        'Numeric Confluence SOP Page ID must contain digits only (for example 98402104) or remain blank.'
      );
      return;
    }

    if (
      !Number.isFinite(parsedMaxCurrent) ||
      parsedMaxCurrent <= 0 ||
      !Number.isFinite(parsedMinKv) ||
      parsedMinKv < 0 ||
      !Number.isFinite(parsedMaxKv) ||
      parsedMinKv >= parsedMaxKv ||
      !Number.isFinite(parsedMinTemp) ||
      parsedMinTemp < -273.15 ||
      !Number.isFinite(parsedMaxTemp) ||
      parsedMinTemp >= parsedMaxTemp ||
      !Number.isFinite(parsedTol) ||
      parsedTol < 0 ||
      parsedTol >= 100 ||
      !Number.isFinite(parsedCooldown) ||
      parsedCooldown < 0
    ) {
      setFormError(
        'Enter finite physical limits: current > 0 A, voltage >= 0 kV (min < max), temperature >= -273.15 °C (min < max), sensor tolerance in 0–99.9%, and cooldown >= 0 min.'
      );
      return;
    }

    const tol = parsedTol / 100;
    if (!(parsedMinKv * (1 + tol) <= parsedMaxKv * (1 - tol))) {
      setFormError(
        `Operating voltage span (${parsedMinKv.toFixed(2)}–${parsedMaxKv.toFixed(2)} kV) is narrower than the ±${parsedTol.toFixed(1)}% sensor-tolerance span; widen the voltage bounds or reduce sensor tolerance.`
      );
      return;
    }

    const minFeasibleC = Math.max(
      parsedMinTemp + 1,
      (parsedMinTemp + 273.15) / (1 - tol) - 273.15
    );
    const maxFeasibleC = Math.min(
      parsedMaxTemp - 1,
      (parsedMaxTemp + 273.15) / (1 + tol) - 273.15
    );
    if (minFeasibleC > maxFeasibleC) {
      setFormError(
        `Thermal operating span (${parsedMinTemp.toFixed(1)} °C to ${parsedMaxTemp.toFixed(1)} °C) is narrower than the ±${parsedTol.toFixed(1)}% Kelvin sensor-tolerance span (min ±1.00 °C floor); widen the temperature bounds or reduce sensor tolerance.`
      );
      return;
    }

    setSubmitting(true);
    try {
      await onCreateCustomEnvelope({
        siteCode: siteCode.trim() || 'BAY-CUSTOM-09',
        title: title.trim() || 'Custom Operating Envelope',
        maxCurrentA: parsedMaxCurrent,
        minVoltageKv: parsedMinKv,
        maxVoltageKv: parsedMaxKv,
        minTempC: parsedMinTemp,
        maxTempC: parsedMaxTemp,
        sensorTolerancePct: parsedTol,
        cooldownMinutes: parsedCooldown,
        requiredIsolationsCsv,
        confluencePageId: trimmedPageId || undefined,
      });
      onClose();
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Failed to persist custom operating envelope.'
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
        aria-labelledby="custom-envelope-dialog-title"
      >
        <div className="panel-header">
          <h2 id="custom-envelope-dialog-title" className="panel-title">
            Create Custom Operating Envelope
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        {formError ? (
          <div className="status-banner status-banner-danger" role="alert">
            {formError}
          </div>
        ) : null}

        <form className="field-group" onSubmit={handleSubmit}>
          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-site-code">
                Site / Bay Code
              </label>
              <input
                id="custom-env-site-code"
                data-testid="custom-env-site-code"
                className="field-input"
                type="text"
                value={siteCode}
                onChange={(e) => setSiteCode(e.target.value)}
                required
              />
            </div>
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-max-current">
                Max Phase Current (A)
              </label>
              <input
                id="custom-env-max-current"
                data-testid="custom-env-max-current-a"
                className="field-input tabular-telemetry"
                type="number"
                step="0.1"
                min="1"
                value={maxCurrentA}
                onChange={(e) => setMaxCurrentA(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field-item">
            <label className="field-label" htmlFor="custom-env-title">
              Envelope Title
            </label>
            <input
              id="custom-env-title"
              data-testid="custom-env-title"
              className="field-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </div>

          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-min-kv">
                Min Voltage (kV)
              </label>
              <input
                id="custom-env-min-kv"
                className="field-input tabular-telemetry"
                type="number"
                step="0.01"
                min="0"
                value={minVoltageKv}
                onChange={(e) => setMinVoltageKv(e.target.value)}
                required
              />
            </div>
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-max-kv">
                Max Voltage (kV)
              </label>
              <input
                id="custom-env-max-kv"
                className="field-input tabular-telemetry"
                type="number"
                step="0.01"
                min="0.01"
                value={maxVoltageKv}
                onChange={(e) => setMaxVoltageKv(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-min-temp">
                Min Temperature (°C)
              </label>
              <input
                id="custom-env-min-temp"
                className="field-input tabular-telemetry"
                type="number"
                step="0.5"
                value={minTempC}
                onChange={(e) => setMinTempC(e.target.value)}
                required
              />
            </div>
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-max-temp">
                Max Temperature (°C)
              </label>
              <input
                id="custom-env-max-temp"
                className="field-input tabular-telemetry"
                type="number"
                step="0.5"
                value={maxTempC}
                onChange={(e) => setMaxTempC(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-tol">
                Sensor Tolerance (%)
              </label>
              <input
                id="custom-env-tol"
                className="field-input tabular-telemetry"
                type="number"
                step="0.1"
                min="0"
                value={sensorTolerancePct}
                onChange={(e) => setSensorTolerancePct(e.target.value)}
                required
              />
            </div>
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-cooldown">
                Post-LOTO Cooldown (min)
              </label>
              <input
                id="custom-env-cooldown"
                className="field-input tabular-telemetry"
                type="number"
                step="1"
                min="0"
                value={cooldownMinutes}
                onChange={(e) => setCooldownMinutes(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="field-row-2col">
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-isolations">
                Required Asset Isolations (CSV)
              </label>
              <input
                id="custom-env-isolations"
                className="field-input tabular-telemetry"
                type="text"
                value={requiredIsolationsCsv}
                onChange={(e) => setRequiredIsolationsCsv(e.target.value)}
              />
            </div>
            <div className="field-item">
              <label className="field-label" htmlFor="custom-env-confluence-page">
                Numeric Confluence SOP Page ID
              </label>
              <input
                id="custom-env-confluence-page"
                data-testid="custom-env-confluence-page-id"
                className="field-input tabular-telemetry"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder="Optional (e.g. 98402104 · MAX_CURRENT_A: 240)"
                title="Supported Confluence SOP token format: MAX_CURRENT_A: 240"
                value={confluencePageId}
                onChange={(e) => setConfluencePageId(e.target.value.replace(/[^\d]/g, ''))}
              />
            </div>
          </div>

          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              data-testid="custom-env-submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? 'Saving Envelope...' : 'Save Custom Envelope'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export interface SopRegistryAndDriftPanelProps {
  envelope: SopEnvelope;
  revisions: SopRevision[];
  syncModeLabel: string;
  ownerTeamLabel: string;
  headerTabs?: React.ReactNode;
  onBindConfluencePage?: (
    envelopeId: string | undefined,
    confluencePageId: string | null
  ) => Promise<void>;
}

export function SopRegistryAndDriftPanel({
  envelope,
  revisions,
  syncModeLabel,
  ownerTeamLabel,
  headerTabs,
  onBindConfluencePage,
}: SopRegistryAndDriftPanelProps): React.ReactElement {
  const [pageIdDraft, setPageIdDraft] = useState(envelope.confluencePageId ?? '');
  const [linkingPage, setLinkingPage] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);

  useEffect(() => {
    setPageIdDraft(envelope.confluencePageId ?? '');
    setBindError(null);
  }, [envelope.envelopeId, envelope.confluencePageId]);

  const handleLinkConfluencePage = async (
    e: React.FormEvent<HTMLFormElement>
  ): Promise<void> => {
    e.preventDefault();
    if (!onBindConfluencePage) return;
    setBindError(null);
    const trimmed = pageIdDraft.trim();
    if (trimmed.length > 0 && !/^\d{1,20}$/.test(trimmed)) {
      setBindError('Enter digits only (for example 98402104) or leave blank to unlink.');
      return;
    }
    setLinkingPage(true);
    try {
      await onBindConfluencePage(envelope.envelopeId, trimmed.length > 0 ? trimmed : null);
    } catch (err) {
      setBindError(
        err instanceof Error ? err.message : 'Failed to bind Confluence SOP Page ID.'
      );
    } finally {
      setLinkingPage(false);
    }
  };

  return (
    <section
      className="scada-panel"
      data-testid="instrument-tab-panel"
      aria-labelledby="sop-registry-heading"
    >
      <div className="panel-header">
        {headerTabs ? (
          <>
            <h2 id="sop-registry-heading" className="sr-only">
              SOP Physical Envelope Registry
            </h2>
            {headerTabs}
          </>
        ) : (
          <div className="panel-title-group">
            <Database size={15} aria-hidden="true" />
            <h2 id="sop-registry-heading" className="panel-title">
              SOP Physical Envelope Registry (v{envelope.sopVersion})
            </h2>
          </div>
        )}
        <span className="meta-pill tabular-telemetry">
          SOP v{envelope.sopVersion} · {syncModeLabel}
        </span>
      </div>

      <dl className="kv-grid">
        <div className="kv-item">
          <dt className="kv-term">Max Phase Current</dt>
          <dd className="kv-detail tabular-telemetry">
            {(envelope.maxCurrentMa / 1000).toFixed(1)} A ({envelope.maxCurrentMa.toLocaleString()}{' '}
            mA)
          </dd>
        </div>
        <div className="kv-item">
          <dt className="kv-term">Operating Voltage Band</dt>
          <dd className="kv-detail tabular-telemetry">
            {(envelope.minVoltageMv / 1_000_000).toFixed(2)} –{' '}
            {(envelope.maxVoltageMv / 1_000_000).toFixed(2)} kV
          </dd>
        </div>
        <div className="kv-item">
          <dt className="kv-term">Thermal Operating Bounds</dt>
          <dd className="kv-detail tabular-telemetry">
            {(envelope.minTempCentiC / 100).toFixed(1)} °C to{' '}
            {(envelope.maxTempCentiC / 100).toFixed(1)} °C
          </dd>
        </div>
        <div className="kv-item">
          <dt className="kv-term">Sensor &amp; Thermal Floor</dt>
          <dd className="kv-detail tabular-telemetry">
            ±{envelope.sensorTolerancePct.toFixed(1)}% / min ±
            {(envelope.tempToleranceFloorCentiC / 100).toFixed(2)} °C
          </dd>
        </div>
        <div className="kv-item">
          <dt className="kv-term">Confluence SOP Binding</dt>
          <dd
            className="kv-detail tabular-telemetry"
            title="Supported Confluence SOP token format: MAX_CURRENT_A: 240"
          >
            {envelope.confluencePageId
              ? `Page #${envelope.confluencePageId}`
              : 'Unbound (Native Forge SQL)'}
          </dd>
          {onBindConfluencePage ? (
            <form className="wo-actions" onSubmit={(e) => void handleLinkConfluencePage(e)}>
              <label className="sr-only" htmlFor="inline-confluence-sop-page-id">
                Confluence SOP Page ID
              </label>
              <input
                id="inline-confluence-sop-page-id"
                data-testid="confluence-page-id-input"
                className="field-input tabular-telemetry"
                style={{ flex: '1 1 132px', minWidth: 0, padding: '3px 8px', fontSize: '0.75rem' }}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder="Confluence SOP Page ID"
                aria-label="Confluence SOP Page ID"
                value={pageIdDraft}
                onChange={(e) => {
                  setPageIdDraft(e.target.value.replace(/[^\d]/g, ''));
                  if (bindError) setBindError(null);
                }}
                disabled={linkingPage}
              />
              <button
                type="submit"
                data-testid="bind-confluence-page-btn"
                className="btn btn-compact btn-brand-outline"
                disabled={linkingPage}
              >
                {linkingPage ? 'Linking...' : 'Link Page'}
              </button>
            </form>
          ) : null}
          {bindError ? (
            <span className="headroom-item-breach" role="alert">
              {bindError}
            </span>
          ) : null}
          <span
            className="telemetry-sub"
            title="Confluence XHTML storage pages parse MAX_CURRENT_A: 240 deterministically"
          >
            SOP token: <code className="tabular-telemetry">MAX_CURRENT_A: 240</code>
          </span>
        </div>
        <div className="kv-item">
          <dt className="kv-term">Asset Owner Context</dt>
          <dd className="kv-detail">{ownerTeamLabel}</dd>
        </div>
      </dl>

      <div>
        <h3 className="subpanel-heading">SOP Revision &amp; Drift Audit Trail</h3>
        {revisions.length === 0 ? (
          <p className="telemetry-sub">No revision drift recorded on this operating envelope.</p>
        ) : (
          <ul className="revision-list">
            {revisions.slice(0, 2).map((rev) => (
              <li key={rev.revisionId} className="revision-row">
                <span>
                  <strong className="tabular-telemetry">SOP v{rev.sopVersion}</strong> —{' '}
                  <span className="tabular-telemetry">
                    {(rev.maxCurrentMa / 1000).toFixed(1)} A max
                  </span>{' '}
                  ({rev.changeReason})
                </span>
                <span className="telemetry-sub">{rev.sourceMode}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
