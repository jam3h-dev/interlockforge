import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  Database,
  ExternalLink,
  FlaskConical,
  GitBranch,
  Link2,
  Lock,
  Moon,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Zap,
} from 'lucide-react';
import { detectPromptInjection } from '../../../src/engine/interlockEngine';
import {
  PRESET_SCENARIOS,
  PRESET_SCENARIO_LIST,
  type BuiltInPresetId,
} from '../../../src/engine/seedScenario';
import type {
  IndustryPresetId,
  SafetyVerdict,
  SopEnvelope,
  WorkOrderInterlock,
} from '../../../src/sql/rowMappers';
import {
  applyColorModeToDocument,
  applyRemediationAndIssuePtw,
  applySafeRemediation,
  bindConfluencePage,
  bindWorkOrder,
  createCalibrationRemediationTask,
  createCustomEnvelope,
  getDashboardState,
  openRovoSafetyAdvisor,
  quickBindIssueToActiveEnvelope,
  resolveSurfaceFromSearchParams,
  seedCrisis,
  simulateSopDrift,
  switchPreset,
  warmupSchema,
  type CockpitDashboardState,
  type CockpitRuntimeContext,
  type CockpitSurfaceMode,
  type ColorMode,
  type RovoAdvisorTriggerResult,
} from './bridge/forgeBridgeClient';
import { BaySchematicSvg } from './components/BaySchematicSvg';
import {
  BindWorkOrderModal,
  type BindWorkOrderInputPayload,
} from './components/BindWorkOrderModal';
import { IssuePanelCompactStrip } from './components/IssuePanelCompactStrip';
import { LotoGanttTimeline } from './components/LotoGanttTimeline';
import { PermitToWorkDrawer } from './components/PermitToWorkDrawer';
import {
  CustomEnvelopeModal,
  SopRegistryAndDriftPanel,
  type CustomEnvelopeFormPayload,
} from './components/SopRegistryAndDriftPanel';
import { WhatIfEnvelopeSimulator } from './components/WhatIfEnvelopeSimulator';

export interface AppProps {
  runtimeContext: CockpitRuntimeContext;
}

type InstrumentTabId = 'simulator' | 'registry';

function verdictBadgeClass(verdict: SafetyVerdict): string {
  if (verdict === 'CLEAR_TO_ENERGIZE') return 'verdict-clear';
  if (verdict === 'HOLD_CALIBRATION') return 'verdict-hold';
  return 'verdict-tripped';
}

function verdictRailFill(verdict: SafetyVerdict): string {
  if (verdict === 'CLEAR_TO_ENERGIZE') return 'var(--ds-background-success-bold)';
  if (verdict === 'HOLD_CALIBRATION') return 'var(--ds-background-warning-bold)';
  return 'var(--ds-background-danger-bold)';
}

function verdictSeverityRank(verdict: SafetyVerdict): number {
  if (verdict === 'INTERLOCK_TRIPPED') return 0;
  if (verdict === 'HOLD_CALIBRATION') return 1;
  return 2;
}

function presetIcon(presetId: BuiltInPresetId): React.ReactElement {
  if (presetId === 'MEGAWATT_EV_1MW') {
    return <Cpu size={13} className="segment-icon" aria-hidden="true" />;
  }
  if (presetId === 'PHARMA_AUTOCLAVE') {
    return <FlaskConical size={13} className="segment-icon" aria-hidden="true" />;
  }
  return <Zap size={13} className="segment-icon" aria-hidden="true" />;
}

function parsePositiveFrameWidth(search: string): number | null {
  const raw = new URLSearchParams(search).get('frameWidth');
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return null;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseUrlIssueKey(search: string, fallbackKey: string): string {
  const raw = new URLSearchParams(search).get('issueKey');
  return raw && raw.trim().length > 0 ? raw.trim().toUpperCase() : fallbackKey;
}

function parseUrlSurface(search: string): CockpitSurfaceMode {
  return resolveSurfaceFromSearchParams(new URLSearchParams(search));
}

export function formatWorkOrderDiagnosticSubtitle(
  wo: WorkOrderInterlock,
  envelope: SopEnvelope,
  primaryLotoAssetId: string,
  hasPromptInjection: boolean
): string {
  const plannedA = wo.plannedCurrentMa / 1000;
  const maxA = Math.max(0.1, envelope.maxCurrentMa / 1000);
  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const worstHighA = plannedA * (1 + tolRatio);
  const rawHeadroomPct = ((maxA - worstHighA) / maxA) * 100;
  const isCurrentBreach =
    wo.reasons.includes('ENVELOPE_CURRENT_BREACH') || rawHeadroomPct < 0;
  const headroomPct = isCurrentBreach ? Math.min(0, rawHeadroomPct) : rawHeadroomPct;
  const headroomSign = !isCurrentBreach && headroomPct >= 0 ? '+' : '';
  const formattedHeadroomPct =
    isCurrentBreach && Object.is(Number(headroomPct.toFixed(1)), 0)
      ? '-0.0'
      : headroomPct.toFixed(1);
  const segments: string[] = [
    `${plannedA.toFixed(1)}A / ${maxA.toFixed(1)}A (${headroomSign}${formattedHeadroomPct}% headroom)`,
  ];

  for (const code of wo.reasons) {
    if (code === 'ACTIVE_LOTO_COLLISION') {
      segments.push(`LOTO collision on ${primaryLotoAssetId}`);
    } else if (code === 'ENVELOPE_CURRENT_BREACH') {
      segments.push(
        `Current limit breach — Phase current exceeds sensor-derated SOP limit (${worstHighA.toFixed(1)}A incl. ±${envelope.sensorTolerancePct}% tol)`
      );
    } else if (code === 'SOP_REVISION_DRIFT') {
      segments.push(`SOP drift v${wo.boundSopVersion} -> v${envelope.sopVersion}`);
    } else if (code === 'CALIBRATION_EXPIRED') {
      segments.push('Calibration expired');
    } else if (code === 'MISSING_REQUIRED_ISOLATION') {
      segments.push('Isolation open');
    } else if (code === 'ENVELOPE_VOLTAGE_BREACH') {
      segments.push('Voltage limit breach');
    } else if (
      code === 'ENVELOPE_THERMAL_HIGH_BREACH' ||
      code === 'ENVELOPE_THERMAL_LOW_BREACH'
    ) {
      segments.push('Thermal limit breach');
    } else if (code === 'INVALID_TIME_WINDOW') {
      segments.push('Invalid window');
    } else if (code === 'DIMENSION_MISMATCH') {
      segments.push('Dimension mismatch');
    }
  }

  if (hasPromptInjection) {
    segments.push('Prompt-injection override blocked');
  }
  if (wo.permitCertId) {
    segments.push(wo.permitCertId);
  }
  if (wo.summary) {
    segments.push(wo.summary);
  }

  return segments.join(' · ');
}

function resolveDynamicSeedLabel(activePreset: IndustryPresetId): string {
  switch (activePreset) {
    case 'MEGAWATT_EV_1MW':
      return '1-Click Seed 1MW EV Depot Crisis';
    case 'PHARMA_AUTOCLAVE':
      return '1-Click Seed Pharma Autoclave Crisis';
    case 'CUSTOM':
      return 'Bind or Reset Queue';
    case 'SUBSTATION_22KV':
    default:
      return '1-Click Seed Live Substation Crisis';
  }
}

function resolveDynamicDriftLabel(
  activePreset: IndustryPresetId,
  envelope: SopEnvelope | null
): string {
  if (!envelope) {
    return 'Simulate SOP Limit Drift (280A -> 240A)';
  }
  const currentA = Math.round(envelope.maxCurrentMa / 1000);
  if (activePreset !== 'CUSTOM') {
    const meta = PRESET_SCENARIOS[activePreset];
    const presetDriftA = Math.round(meta.defaultDriftMaxCurrentMa / 1000);
    const nextA = currentA > presetDriftA ? presetDriftA : Math.round(currentA * 0.85);
    return `Simulate SOP Limit Drift (${currentA}A -> ${nextA}A)`;
  }
  const customDriftA = Math.round(currentA * 0.85);
  return `Simulate SOP Limit Drift (${currentA}A -> ${customDriftA}A)`;
}

export function App({ runtimeContext }: AppProps): React.ReactElement {
  const [colorMode, setColorMode] = useState<ColorMode>(runtimeContext.initialTheme);
  const [hasManualTheme, setHasManualTheme] = useState<boolean>(false);
  const [isNarrowScreen, setIsNarrowScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false
  );

  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<CockpitDashboardState | null>(null);

  const [activeTab, setActiveTab] = useState<InstrumentTabId>('simulator');
  const [isBindModalOpen, setIsBindModalOpen] = useState<boolean>(false);
  const [isCustomEnvelopeOpen, setIsCustomEnvelopeOpen] = useState<boolean>(false);
  const [ptwDrawerIssueKey, setPtwDrawerIssueKey] = useState<string | null>(null);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [rovoStatus, setRovoStatus] = useState<RovoAdvisorTriggerResult | null>(null);
  const [copiedRovoPrompt, setCopiedRovoPrompt] = useState<boolean>(false);

  const [parsedFrameWidth, setParsedFrameWidth] = useState<number | null>(() =>
    typeof window !== 'undefined' ? parsePositiveFrameWidth(window.location.search) : null
  );
  const [urlSurface, setUrlSurface] = useState<CockpitSurfaceMode>(() =>
    typeof window !== 'undefined' && !runtimeContext.isForgeHost
      ? parseUrlSurface(window.location.search)
      : runtimeContext.surface
  );
  const [urlIssueKey, setUrlIssueKey] = useState<string>(() =>
    typeof window !== 'undefined'
      ? parseUrlIssueKey(window.location.search, runtimeContext.hostIssueKey ?? 'WO-103')
      : runtimeContext.hostIssueKey ?? 'WO-103'
  );

  const [simCurrentA, setSimCurrentA] = useState<number | undefined>(undefined);
  const [simVerdict, setSimVerdict] = useState<SafetyVerdict>('CLEAR_TO_ENERGIZE');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncUrlState = (): void => {
      const search = window.location.search;
      setParsedFrameWidth(parsePositiveFrameWidth(search));
      if (!runtimeContext.isForgeHost) {
        const nextSurface = parseUrlSurface(search);
        setUrlSurface((prevSurface) => {
          if (prevSurface !== nextSurface) {
            setPtwDrawerIssueKey(null);
            setRovoStatus(null);
          }
          return nextSurface;
        });
        const nextIssueKey = parseUrlIssueKey(search, runtimeContext.hostIssueKey ?? 'WO-103');
        setUrlIssueKey((prev) => {
          if (prev !== nextIssueKey) {
            setPtwDrawerIssueKey(null);
            setRovoStatus(null);
          }
          return nextIssueKey;
        });
        const qTheme = new URLSearchParams(search).get('theme');
        if (qTheme === 'light' || qTheme === 'dark') {
          setColorMode(qTheme);
          applyColorModeToDocument(qTheme);
        }
        void getDashboardState(
          undefined,
          nextSurface === 'issuePanel' ? nextIssueKey : undefined
        )
          .then((next) => setDashboard(next))
          .catch(() => undefined);
      }
    };
    window.addEventListener('popstate', syncUrlState);
    window.addEventListener('ilock:urlchange', syncUrlState);
    return () => {
      window.removeEventListener('popstate', syncUrlState);
      window.removeEventListener('ilock:urlchange', syncUrlState);
    };
  }, [runtimeContext.isForgeHost, runtimeContext.hostIssueKey]);

  useEffect(() => {
    const onResize = (): void => {
      setIsNarrowScreen(window.innerWidth <= 640);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (runtimeContext.isForgeHost || hasManualTheme || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (ev: MediaQueryListEvent): void => {
      const next: ColorMode = ev.matches ? 'dark' : 'light';
      setColorMode(next);
      applyColorModeToDocument(next);
    };
    mq.addEventListener('change', listener);
    return () => mq.removeEventListener('change', listener);
  }, [runtimeContext.isForgeHost, hasManualTheme]);

  // Part A [P0-1]: Cold-Install warmupSchema await in Forge + automatic issuePanel SUBSTATION_22KV bootstrap
  const loadInitialTelemetry = useCallback(async () => {
    setLoading(true);
    setErrorState(null);
    if (runtimeContext.isForgeHost) {
      await warmupSchema().catch(() => undefined);
    } else {
      void warmupSchema().catch(() => undefined);
    }

    try {
      const initialSurface = runtimeContext.isForgeHost
        ? runtimeContext.surface
        : typeof window !== 'undefined'
          ? parseUrlSurface(window.location.search)
          : runtimeContext.surface;
      const hostKey =
        initialSurface === 'issuePanel'
          ? runtimeContext.isForgeHost
            ? (runtimeContext.hostIssueKey ?? undefined)
            : typeof window !== 'undefined'
              ? parseUrlIssueKey(window.location.search, runtimeContext.hostIssueKey ?? 'WO-103')
              : (runtimeContext.hostIssueKey ?? 'WO-103')
          : undefined;
      let next = await getDashboardState(undefined, hostKey);
      if (initialSurface === 'issuePanel' && next.envelope === null) {
        next = await switchPreset('SUBSTATION_22KV');
      }
      setDashboard(next);
    } catch (err) {
      setErrorState(
        err instanceof Error
          ? err.message
          : 'Failed to load substation interlock state from Forge SQL.'
      );
    } finally {
      setLoading(false);
    }
  }, [runtimeContext.isForgeHost, runtimeContext.surface, runtimeContext.hostIssueKey]);

  useEffect(() => {
    void loadInitialTelemetry();
  }, [loadInitialTelemetry]);

  const handleInitColdEnvelope = async (): Promise<void> => {
    setBusyAction('cold-init');
    setErrorState(null);
    try {
      const next = await switchPreset('SUBSTATION_22KV');
      setDashboard(next);
    } catch (err) {
      setErrorState(
        err instanceof Error ? err.message : 'Failed to initialize Substation Bay B-04 envelope.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleTheme = (): void => {
    if (runtimeContext.isForgeHost) return;
    const next: ColorMode = colorMode === 'light' ? 'dark' : 'light';
    setHasManualTheme(true);
    setColorMode(next);
    applyColorModeToDocument(next);
  };

  const handleSelectPreset = async (presetId: BuiltInPresetId): Promise<void> => {
    setBusyAction(`preset-${presetId}`);
    setErrorState(null);
    try {
      const next = await switchPreset(presetId);
      setDashboard(next);
    } catch (err) {
      setErrorState(err instanceof Error ? err.message : 'Failed to switch industry preset.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSeedCrisis = async (): Promise<void> => {
    if (dashboard?.activePreset === 'CUSTOM') {
      setIsBindModalOpen(true);
      return;
    }
    setBusyAction('seed');
    setErrorState(null);
    try {
      const next = await seedCrisis(dashboard?.activePreset, runtimeContext.projectKey);
      setDashboard(next);
    } catch (err) {
      setErrorState(err instanceof Error ? err.message : 'Crisis seeding failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateDrift = async (): Promise<void> => {
    setBusyAction('drift');
    setErrorState(null);
    try {
      const activeEnv = dashboard?.envelope;
      let nextLimitMa: number | undefined;
      if (activeEnv && dashboard) {
        const currentPreset = dashboard.activePreset;
        if (currentPreset !== 'CUSTOM') {
          const defaultDrift = PRESET_SCENARIOS[currentPreset].defaultDriftMaxCurrentMa;
          nextLimitMa =
            activeEnv.maxCurrentMa > defaultDrift
              ? defaultDrift
              : Math.round(activeEnv.maxCurrentMa * 0.85);
        } else {
          nextLimitMa = Math.round(activeEnv.maxCurrentMa * 0.85);
        }
      }
      const next = await simulateSopDrift(activeEnv?.envelopeId, nextLimitMa);
      setDashboard(next);
    } catch (err) {
      setErrorState(err instanceof Error ? err.message : 'SOP limit drift simulation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateCustomEnvelope = async (payload: CustomEnvelopeFormPayload): Promise<void> => {
    const next = await createCustomEnvelope(payload);
    setDashboard(next);
  };

  const handleBindConfluencePage = async (
    envelopeId: string | undefined,
    confluencePageId: string | null
  ): Promise<void> => {
    const next = await bindConfluencePage(envelopeId, confluencePageId);
    setDashboard(next);
  };

  const handleBindWorkOrder = async (payload: BindWorkOrderInputPayload): Promise<void> => {
    const next = await bindWorkOrder(payload);
    setDashboard(next);
  };

  const handleQuickBindHostIssue = async (issueKey: string): Promise<void> => {
    if (!dashboard?.envelope) return;
    const next = await quickBindIssueToActiveEnvelope(issueKey, dashboard.envelope);
    setDashboard(next);
  };

  const handleAskRovo = async (wo: WorkOrderInterlock): Promise<void> => {
    if (!dashboard?.envelope) return;
    setCopiedRovoPrompt(false);
    try {
      const res = await openRovoSafetyAdvisor(wo, dashboard.envelope, runtimeContext.projectKey);
      setRovoStatus(res);
    } catch {
      const fallbackPrompt = `Evaluate safety interlock status on ${wo.issueKey} (${wo.summary}) at ${dashboard.envelope.siteCode} under SOP v${dashboard.envelope.sopVersion}. Verify safe non-conflicting switching window and operating parameters without waiving LOTO locks.`;
      setRovoStatus({
        opened: false,
        mode: 'ROVO_UNAVAILABLE_FALLBACK',
        issueKey: wo.issueKey,
        payload: {
          type: 'forge',
          agentName: 'Interlock Safety Advisor',
          agentKey: 'interlock-safety-advisor',
          prompt: fallbackPrompt,
        },
      });
    }
  };

  const handleCopyRovoPrompt = async (promptText: string): Promise<void> => {
    const formatted = `@Interlock Safety Advisor ${promptText}`;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(formatted);
      }
      setCopiedRovoPrompt(true);
    } catch {
      setCopiedRovoPrompt(true);
    }
  };

  const handleApplyDrawerRemediation = async (issueKey: string): Promise<CockpitDashboardState> => {
    const next = await applySafeRemediation(issueKey, dashboard?.envelope?.envelopeId);
    setDashboard(next);
    return next;
  };

  const handleCreateCalibrationTask = async (issueKey: string, assetId?: string) => {
    const result = await createCalibrationRemediationTask(
      issueKey,
      assetId,
      runtimeContext.projectKey
    );
    if (result.state) {
      setDashboard(result.state);
    }
    if (!result.ok || !result.created || result.mode === 'REJECTED') {
      throw new Error(
        result.summary || 'Calibration remediation task creation was rejected.'
      );
    }
    return {
      remediationIssueKey: result.remediationIssueKey,
      summary: result.summary,
      mode: result.mode,
    };
  };

  const handleIssuePermitCertificate = async (issueKey: string) => {
    const result = await applyRemediationAndIssuePtw(issueKey, dashboard?.envelope?.envelopeId);
    setDashboard(result.state);
    return {
      workOrder: result.workOrder,
      certificate: result.certificate,
    };
  };

  const handleSimulationChange = useCallback((currentA: number, verdict: SafetyVerdict) => {
    setSimCurrentA(currentA);
    setSimVerdict(verdict);
  }, []);

  const activePreset: IndustryPresetId = dashboard?.activePreset ?? 'SUBSTATION_22KV';
  const envelope = dashboard?.envelope ?? null;
  const workOrders = dashboard?.workOrders ?? [];
  const assets = dashboard?.assets ?? [];
  const revisions = dashboard?.revisions ?? [];

  const sortedWorkOrders = useMemo(() => {
    return [...workOrders].sort((a, b) => {
      const rankDiff = verdictSeverityRank(a.verdict) - verdictSeverityRank(b.verdict);
      if (rankDiff !== 0) return rankDiff;
      return a.issueKey.localeCompare(b.issueKey);
    });
  }, [workOrders]);

  const clearCount = workOrders.filter((w) => w.verdict === 'CLEAR_TO_ENERGIZE').length;
  const trippedCount = workOrders.filter((w) => w.verdict === 'INTERLOCK_TRIPPED').length;
  const holdCount = workOrders.filter((w) => w.verdict === 'HOLD_CALIBRATION').length;
  const activeLotoAssets = assets.filter((a) => a.lotoLockActive);
  const activeLotoCount = activeLotoAssets.length;
  const primaryLotoAssetId = activeLotoAssets[0]?.assetId ?? assets[0]?.assetId ?? 'ASSET-CB-204';
  const isTwgLive = dashboard?.ownerContext.source === 'TEAMWORK_GRAPH';

  const primaryTrippedIssueKey = useMemo(() => {
    if (selectedIssueKey) {
      const selectedWo = sortedWorkOrders.find((w) => w.issueKey === selectedIssueKey);
      if (selectedWo && selectedWo.verdict === 'INTERLOCK_TRIPPED') {
        return selectedWo.issueKey;
      }
    }
    return sortedWorkOrders.find((w) => w.verdict === 'INTERLOCK_TRIPPED')?.issueKey ?? null;
  }, [selectedIssueKey, sortedWorkOrders]);

  const activeDrawerWorkOrder =
    ptwDrawerIssueKey !== null
      ? workOrders.find((w) => w.issueKey === ptwDrawerIssueKey) ?? null
      : null;

  const activeSurface: CockpitSurfaceMode = runtimeContext.isForgeHost
    ? runtimeContext.surface
    : urlSurface;

  // ─── SURFACE A: Real Jira Issue Panel (0px Global Control Room Header Bloat) ─
  if (activeSurface === 'issuePanel') {
    const resolvedHostKey = runtimeContext.isForgeHost
      ? (runtimeContext.hostIssueKey ?? 'WO-103')
      : urlIssueKey;
    const isIssuePanelModalOpen =
      Boolean(activeDrawerWorkOrder) || isBindModalOpen || isCustomEnvelopeOpen;

    const issuePanelContent = (
      <div
        className={`issue-panel-shell ${
          isIssuePanelModalOpen ? 'issue-panel-modal-open' : ''
        } ${
          parsedFrameWidth !== null ? 'issue-panel-shell-framed' : ''
        }`
          .replace(/\s+/g, ' ')
          .trim()}
      >
        {rovoStatus ? (
          <div
            data-testid="rovo-advisor-status"
            className="status-banner"
            role="status"
            aria-live="polite"
          >
            {rovoStatus.opened ? (
              <span>
                <strong>Rovo Agent Dispatched:</strong> {rovoStatus.payload.agentName} (
                <code className="tabular-telemetry">{rovoStatus.payload.agentKey}</code>) for{' '}
                <strong className="tabular-telemetry">{rovoStatus.issueKey}</strong>
              </span>
            ) : (
              <span>
                <strong>
                  Rovo Safety Advisor Prompt Ready ({rovoStatus.payload.agentName} — Rovo Chat not
                  enabled on this site):
                </strong>{' '}
                <code className="tabular-telemetry">
                  @Interlock Safety Advisor {rovoStatus.payload.prompt}
                </code>
              </span>
            )}
            <div className="wo-actions">
              {!rovoStatus.opened ? (
                <button
                  type="button"
                  data-testid="copy-rovo-prompt-btn"
                  className="btn btn-compact btn-brand-outline"
                  onClick={() => void handleCopyRovoPrompt(rovoStatus.payload.prompt)}
                >
                  {copiedRovoPrompt ? 'Copied Rovo Prompt' : 'Copy Rovo Prompt'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-compact"
                onClick={() => {
                  setRovoStatus(null);
                  setCopiedRovoPrompt(false);
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}

        {loading ? (
          <main className="state-container" aria-busy="true" aria-label="Loading issue interlock">
            <h1 className="issue-panel-title">Synchronizing Issue Safety Interlock</h1>
            <div className="skeleton-line" />
            <div className="skeleton-line" />
          </main>
        ) : errorState ? (
          <main className="state-container" role="alert">
            <h1 className="issue-panel-title">Safety Telemetry Unavailable</h1>
            <p>{errorState}</p>
            <div className="wo-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void loadInitialTelemetry()}
              >
                Retry Telemetry Sync
              </button>
            </div>
          </main>
        ) : !envelope ? (
          <main className="state-container">
            <h1 className="issue-panel-title">No Operating Envelope Initialized</h1>
            <p>
              Initialize the baseline 22kV Substation Bay B-04 operating envelope to evaluate
              deterministic LOTO and calibration interlocks on this ticket.
            </p>
            <div className="wo-actions">
              <button
                type="button"
                data-testid="cta-init-cold-envelope"
                className="btn btn-primary"
                onClick={() => void handleInitColdEnvelope()}
                disabled={busyAction === 'cold-init'}
              >
                1-Click Initialize Substation Envelope
              </button>
            </div>
          </main>
        ) : (
          <main>
            <IssuePanelCompactStrip
              hostIssueKey={resolvedHostKey}
              siteUrl={runtimeContext.siteUrl}
              envelope={envelope}
              assets={assets}
              workOrders={workOrders}
              onAskRovo={handleAskRovo}
              onOpenPtwDrawer={(wo) => setPtwDrawerIssueKey(wo.issueKey)}
              onQuickBindIssue={handleQuickBindHostIssue}
              onConfigureLoad={() => setIsBindModalOpen(true)}
            />
          </main>
        )}

        {envelope ? (
          <BindWorkOrderModal
            isOpen={isBindModalOpen}
            initialIssueKey={resolvedHostKey}
            envelope={envelope}
            existingWorkOrder={
              resolvedHostKey
                ? (workOrders.find(
                    (w) => w.issueKey.toUpperCase() === resolvedHostKey.trim().toUpperCase()
                  ) ?? null)
                : null
            }
            onClose={() => setIsBindModalOpen(false)}
            onBindWorkOrder={handleBindWorkOrder}
          />
        ) : null}

        {envelope ? (
          <PermitToWorkDrawer
            workOrder={activeDrawerWorkOrder}
            siteUrl={runtimeContext.siteUrl}
            envelope={envelope}
            assets={assets}
            peerWorkOrders={workOrders.filter((w) => w.issueKey !== ptwDrawerIssueKey)}
            onClose={() => setPtwDrawerIssueKey(null)}
            onApplySafeRemediation={handleApplyDrawerRemediation}
            onCreateCalibrationTask={handleCreateCalibrationTask}
            onIssuePermitCertificate={handleIssuePermitCertificate}
          />
        ) : null}
      </div>
    );

    if (parsedFrameWidth !== null) {
      return (
        <div className="jira-host-mock-frame" data-testid="jira-host-mock-frame">
          <div
            className="jira-host-mock-breadcrumb tabular-telemetry"
            style={{ maxWidth: `${parsedFrameWidth}px` }}
          >
            Projects / Grid Operations / {resolvedHostKey} · Jira Issue Panel
          </div>
          <div
            className="jira-host-mock-column"
            style={{ maxWidth: `${parsedFrameWidth}px` }}
          >
            {issuePanelContent}
          </div>
        </div>
      );
    }

    return issuePanelContent;
  }

  // ─── SURFACE B: Project Page Industrial SCADA Control Room ───────────────────
  const primaryBlockedWo = sortedWorkOrders[0] ?? null;
  const seedCtaLabel = resolveDynamicSeedLabel(activePreset);
  const driftCtaLabel = resolveDynamicDriftLabel(activePreset, envelope);

  const deduplicatedInstrumentTabs = (
    <div
      className="segmented-control"
      role="tablist"
      aria-label="Operating envelope instruments"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'simulator'}
        data-testid="tab-what-if-simulator"
        className="segmented-item"
        onClick={() => setActiveTab('simulator')}
      >
        <SlidersHorizontal size={13} className="segment-icon" aria-hidden="true" />
        <span>What-If Physics (&lt;5ms)</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'registry'}
        data-testid="tab-sop-registry"
        className="segmented-item"
        onClick={() => setActiveTab('registry')}
      >
        <Database size={13} className="segment-icon" aria-hidden="true" />
        <span>SOP Envelope Registry</span>
      </button>
    </div>
  );

  return (
    <div className="scada-shell">
      {/* Flush Architectural SCADA Command Bar */}
      <header className="scada-topbar command-bar">
        <div className="command-bar-inner">
          <div className="scada-topbar-row">
            <div className="scada-brand-group">
              <Shield size={20} color="var(--ilock-brand-bold)" aria-hidden="true" />
              <h1 className="scada-title">InterlockForge Control Room</h1>
              {envelope ? (
                <span className="meta-pill tabular-telemetry">
                  {envelope.siteCode} · SOP v{envelope.sopVersion}
                </span>
              ) : null}
            </div>

            <div className="scada-utility-actions">
              <button
                type="button"
                data-testid="cta-bind-work-order"
                className="btn btn-compact btn-ghost"
                onClick={() => setIsBindModalOpen(true)}
                disabled={!envelope}
              >
                <Link2 size={13} aria-hidden="true" />
                <span>Bind Ticket</span>
              </button>

              <button
                type="button"
                data-testid="cta-custom-envelope"
                className="btn btn-compact btn-ghost"
                onClick={() => setIsCustomEnvelopeOpen(true)}
                disabled={!envelope}
              >
                <SlidersHorizontal size={13} aria-hidden="true" />
                <span>New SOP</span>
              </button>

              {!runtimeContext.isForgeHost ? (
                <button
                  type="button"
                  data-testid="theme-toggle"
                  className="btn btn-compact btn-ghost"
                  onClick={handleToggleTheme}
                  aria-label={`Switch to ${colorMode === 'light' ? 'dark' : 'light'} theme`}
                >
                  {colorMode === 'light' ? (
                    <>
                      <Moon size={13} aria-hidden="true" />
                      <span>Dark Mode</span>
                    </>
                  ) : (
                    <>
                      <Sun size={13} aria-hidden="true" />
                      <span>Light Mode</span>
                    </>
                  )}
                </button>
              ) : null}
            </div>
          </div>

          <div className="scada-command-strip">
            {/* Unified Segmented Control for Industry Presets */}
            <div
              className="segmented-control"
              role="tablist"
              aria-label="Industry operating presets"
            >
              {PRESET_SCENARIO_LIST.map((preset) => {
                const selected = activePreset === preset.presetId;
                return (
                  <button
                    key={preset.presetId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-testid={`preset-${preset.presetId}`}
                    className="segmented-item"
                    onClick={() => void handleSelectPreset(preset.presetId)}
                    disabled={busyAction === `preset-${preset.presetId}`}
                  >
                    {presetIcon(preset.presetId)}
                    <span>{isNarrowScreen ? preset.shortLabel : preset.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Primary Brand Seed CTA + Crisp Amber-Accented Drift Outline CTA */}
            <div className="hero-cta-group">
              <button
                type="button"
                data-testid="cta-seed-crisis"
                className="btn btn-primary"
                onClick={() => void handleSeedCrisis()}
                disabled={busyAction === 'seed'}
              >
                <Zap size={14} aria-hidden="true" />
                <span>{busyAction === 'seed' ? 'Seeding Crisis...' : seedCtaLabel}</span>
              </button>

              <button
                type="button"
                data-testid="cta-simulate-drift"
                className="btn btn-warning-outline"
                onClick={() => void handleSimulateDrift()}
                disabled={busyAction === 'drift' || !envelope}
              >
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{busyAction === 'drift' ? 'Applying Drift...' : driftCtaLabel}</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <div className="scada-main-wrap scada-column">
        {rovoStatus ? (
          <div
            data-testid="rovo-advisor-status"
            className="status-banner"
            role="status"
            aria-live="polite"
          >
            {rovoStatus.opened ? (
              <span>
                <strong>Rovo Agent Dispatched:</strong> {rovoStatus.payload.agentName} (
                <code className="tabular-telemetry">{rovoStatus.payload.agentKey}</code>) for{' '}
                <strong className="tabular-telemetry">{rovoStatus.issueKey}</strong> [
                {rovoStatus.mode}]
              </span>
            ) : (
              <span>
                <strong>
                  Rovo Safety Advisor Prompt Ready ({rovoStatus.payload.agentName} — Rovo Chat not
                  enabled on this site):
                </strong>{' '}
                <code className="tabular-telemetry">
                  @Interlock Safety Advisor {rovoStatus.payload.prompt}
                </code>
              </span>
            )}
            <div className="wo-actions">
              {!rovoStatus.opened ? (
                <button
                  type="button"
                  data-testid="copy-rovo-prompt-btn"
                  className="btn btn-compact btn-brand-outline"
                  onClick={() => void handleCopyRovoPrompt(rovoStatus.payload.prompt)}
                >
                  {copiedRovoPrompt ? 'Copied Rovo Prompt' : 'Copy Rovo Prompt'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-compact"
                onClick={() => {
                  setRovoStatus(null);
                  setCopiedRovoPrompt(false);
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}

        {/* State 1: Frame-0 0-CLS Loading State */}
        {loading ? (
          <main className="state-container" aria-busy="true" aria-label="Loading SCADA telemetry">
            <h2 className="panel-title">Synchronizing Deterministic Forge SQL Interlock State</h2>
            <div className="skeleton-line" />
            <div className="skeleton-line" />
            <div className="skeleton-line" />
          </main>
        ) : errorState ? (
          /* State 2: Actionable Error State */
          <main className="state-container" role="alert">
            <h2 className="panel-title">Telemetry Synchronization Halted</h2>
            <p>{errorState}</p>
            <div className="wo-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void loadInitialTelemetry()}
              >
                Retry Telemetry Sync
              </button>
            </div>
          </main>
        ) : !envelope ? (
          /* Cold Uninitialized Fallback State */
          <main className="state-container">
            <h2 className="panel-title">No Operating Envelope Configured</h2>
            <p>
              Initialize the 22kV Substation Bay B-04 safety envelope in Forge SQL to activate
              deterministic physical interlock evaluation.
            </p>
            <div className="wo-actions">
              <button
                type="button"
                data-testid="cta-init-cold-envelope"
                className="btn btn-primary"
                onClick={() => void handleInitColdEnvelope()}
                disabled={busyAction === 'cold-init'}
              >
                1-Click Initialize Substation Envelope
              </button>
            </div>
          </main>
        ) : workOrders.length === 0 ? (
          /* State 3: Actionable Empty State */
          <main className="state-container">
            <h2 className="panel-title">No Work Orders Bound to {envelope.title}</h2>
            <p>
              Seed the switching crisis scenario or bind an existing Jira ticket key to activate
              deterministic physical interlock enforcement.
            </p>
            <div className="wo-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSeedCrisis()}
              >
                {activePreset === 'CUSTOM' ? 'Bind or Reset Queue' : seedCtaLabel}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setIsBindModalOpen(true)}
              >
                Bind Jira Ticket Key
              </button>
            </div>

            <WhatIfEnvelopeSimulator
              envelope={envelope}
              assets={assets}
              onSimulationChange={handleSimulationChange}
            />
          </main>
        ) : (
          /* State 4: High-Density Above-the-Fold SCADA Control Room */
          <main className="scada-column">
            {/* Sleek Single Horizontal Architectural 4-KPI Telemetry Strip */}
            <section
              className="telemetry-strip kpi-strip"
              data-testid="kpi-telemetry-strip"
              aria-label="Bay operating telemetry summary"
            >
            <div className="telemetry-cell">
              <span className="telemetry-eyebrow">
                <Zap size={13} aria-hidden="true" />
                <span>Operating Envelope</span>
              </span>
              <span className="telemetry-value tabular-telemetry">
                {(envelope.maxCurrentMa / 1000).toFixed(1)} A Max
              </span>
              <span className="telemetry-sub tabular-telemetry">
                SOP v{envelope.sopVersion} · {(envelope.minVoltageMv / 1_000_000).toFixed(1)}–
                {(envelope.maxVoltageMv / 1_000_000).toFixed(1)} kV
              </span>
            </div>

            <div className="telemetry-cell">
              <span className="telemetry-eyebrow">
                <Activity size={13} aria-hidden="true" />
                <span>Interlock Verdict Matrix</span>
              </span>
              <div className="kpi-matrix-row">
                <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true">
                  <circle cx="4" cy="5" r="3.5" fill="var(--ds-background-danger-bold)" />
                  <circle cx="13" cy="5" r="3.5" fill="var(--ds-background-warning-bold)" />
                  <circle cx="22" cy="5" r="3.5" fill="var(--ds-background-success-bold)" />
                </svg>
                <span
                  data-testid="kpi-verdict-matrix"
                  className="telemetry-value tabular-telemetry"
                >
                  {trippedCount} Tripped · {holdCount} Hold · {clearCount} Clear
                </span>
              </div>
              <span className="telemetry-sub">
                Fail-closed deterministic check ({workOrders.length} bound)
              </span>
            </div>

            <div className="telemetry-cell">
              <span className="telemetry-eyebrow">
                <Lock size={13} aria-hidden="true" />
                <span>LOTO &amp; Cooldown</span>
              </span>
              <span className="telemetry-value tabular-telemetry">
                {activeLotoCount} Active Lock{activeLotoCount === 1 ? '' : 's'}
              </span>
              <span className="telemetry-sub tabular-telemetry">
                +{Math.round(envelope.cooldownMs / 60000)} min discharge guard
              </span>
            </div>

            <div className="telemetry-cell">
              <span className="telemetry-eyebrow">
                <GitBranch size={13} aria-hidden="true" />
                <span>Registry &amp; Graph Context</span>
              </span>
              <span className="telemetry-value" data-testid="kpi-graph-context">
                {isTwgLive
                  ? 'Teamwork Graph Live'
                  : dashboard?.syncStatus.synced
                    ? 'Confluence Synced'
                    : 'Forge SQL Registry'}
              </span>
              <span className="telemetry-sub tabular-telemetry">
                {isTwgLive ? (
                  <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                    <circle cx="4" cy="4" r="3.5" fill="var(--ds-background-success-bold)" />
                  </svg>
                ) : null}
                <span>
                  {dashboard?.syncStatus.synced ? 'Confluence SOP · ' : ''}
                  {(dashboard?.ownerContext.ownerTeamAri ?? envelope.ownerTeamAri).replace(
                    'ari:cloud:identity::team/',
                    'team:'
                  )}
                </span>
              </span>
            </div>
          </section>

          {/* Above-the-Fold 2-Column SCADA Workspace */}
          <div className="scada-workspace-grid">
            {/* Left Column: CAD IEC 60617 Schematic + Synchronized UTC Hazard-Band Gantt */}
            <div className="scada-column">
              <BaySchematicSvg
                envelope={envelope}
                assets={assets}
                workOrders={workOrders}
                simulatedCurrentA={simCurrentA}
                simulatedTripped={simVerdict === 'INTERLOCK_TRIPPED'}
              />

              <LotoGanttTimeline
                envelope={envelope}
                assets={assets}
                workOrders={workOrders}
              />
            </div>

            {/* Right Column: Industrial Dispatch List + Deduplicated Precision Gauge Sliders */}
            <div className="scada-column">
              <section
                className="scada-panel"
                data-testid="work-order-queue"
                aria-labelledby="work-orders-heading"
              >
                <div className="panel-header">
                  <div className="panel-title-group">
                    <Shield size={15} aria-hidden="true" />
                    <h2 id="work-orders-heading" className="panel-title">
                      Active Work Orders &amp; PTW Queue
                    </h2>
                  </div>

                  {primaryBlockedWo ? (
                    <button
                      type="button"
                      data-testid="ask-rovo-btn"
                      className="btn btn-compact btn-brand-outline"
                      onClick={() => void handleAskRovo(primaryBlockedWo)}
                    >
                      <Sparkles size={13} aria-hidden="true" />
                      <span>Ask Rovo Safety Advisor ({primaryBlockedWo.issueKey})</span>
                    </button>
                  ) : null}
                </div>

                <div className="queue-list">
                  {sortedWorkOrders.map((wo) => {
                    const isClear = wo.verdict === 'CLEAR_TO_ENERGIZE';
                    const isPrimaryTrippedFocus =
                      wo.verdict === 'INTERLOCK_TRIPPED' &&
                      wo.issueKey === primaryTrippedIssueKey;
                    const injectionScan = detectPromptInjection(
                      wo.summary,
                      wo.untrustedNotes
                    );
                    const hasPromptInjection = injectionScan.detected;

                    const diagnosticLine = formatWorkOrderDiagnosticSubtitle(
                      wo,
                      envelope,
                      primaryLotoAssetId,
                      hasPromptInjection
                    );

                    return (
                      <div
                        key={wo.workOrderId}
                        data-testid={`wo-row-${wo.issueKey}`}
                        className="dispatch-row"
                        onClick={() => setSelectedIssueKey(wo.issueKey)}
                      >
                        {/* 3px Vertical Semantic Severity Rail */}
                        <svg
                          className="severity-rail-svg"
                          viewBox="0 0 3 40"
                          preserveAspectRatio="none"
                          aria-hidden="true"
                        >
                          <rect
                            width="3"
                            height="40"
                            rx="1.5"
                            fill={verdictRailFill(wo.verdict)}
                          />
                        </svg>

                        <div className="dispatch-body">
                          <div className="queue-top-line">
                            <div className="queue-id-line">
                              <strong className="queue-issue-key tabular-telemetry">
                                {wo.issueKey}
                              </strong>
                              <code
                                data-testid={`verdict-${wo.issueKey}`}
                                className={`verdict-badge tabular-telemetry ${verdictBadgeClass(
                                  wo.verdict
                                )}`}
                              >
                                {wo.verdict}
                              </code>

                              {hasPromptInjection ? (
                                <span
                                  data-testid={`prompt-injection-badge-${wo.issueKey}`}
                                  className="verdict-badge verdict-hold tabular-telemetry"
                                  title={
                                    injectionScan.auditNote ??
                                    'Untrusted prompt-injection override directive blocked'
                                  }
                                >
                                  INJECTION BLOCKED
                                </span>
                              ) : null}

                              {!wo.isVirtual && runtimeContext.siteUrl ? (
                                <a
                                  href={`${runtimeContext.siteUrl}/browse/${wo.issueKey}`}
                                  className="jira-link"
                                  target="_top"
                                  rel="noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  Open {wo.issueKey} <ExternalLink size={11} aria-hidden="true" />
                                </a>
                              ) : !wo.isVirtual ? (
                                <span className="meta-pill tabular-telemetry">
                                  Jira Issue {wo.issueKey}
                                </span>
                              ) : (
                                <span
                                  data-testid={`virtual-badge-${wo.issueKey}`}
                                  className="meta-pill tabular-telemetry"
                                >
                                  Forge SQL Seed
                                </span>
                              )}
                            </div>

                            <div className="wo-actions">
                              <button
                                type="button"
                                data-testid={`ask-rovo-btn-${wo.issueKey}`}
                                className="btn btn-compact btn-ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedIssueKey(wo.issueKey);
                                  void handleAskRovo(wo);
                                }}
                              >
                                <Sparkles size={12} aria-hidden="true" />
                                <span>Rovo</span>
                              </button>

                              <button
                                type="button"
                                data-testid={`open-ptw-drawer-${wo.issueKey}`}
                                className={`btn btn-compact ${
                                  isPrimaryTrippedFocus ? 'btn-danger' : ''
                                }`.trim()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedIssueKey(wo.issueKey);
                                  setPtwDrawerIssueKey(wo.issueKey);
                                }}
                              >
                                {isClear
                                  ? 'Issue / View PTW'
                                  : wo.verdict === 'HOLD_CALIBRATION'
                                    ? 'Resolve Cal Hold & PTW'
                                    : 'Remediate & Unlock PTW'}
                              </button>
                            </div>
                          </div>

                          <div
                            className="queue-diagnostic-line tabular-telemetry"
                            title={diagnosticLine}
                          >
                            {diagnosticLine}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Deduplicated Tabbed Instrument Card: What-If Physics (<5ms) | SOP Envelope Registry */}
              {activeTab === 'simulator' ? (
                <WhatIfEnvelopeSimulator
                  envelope={envelope}
                  assets={assets}
                  headerTabs={deduplicatedInstrumentTabs}
                  onSimulationChange={handleSimulationChange}
                />
              ) : (
                <SopRegistryAndDriftPanel
                  envelope={envelope}
                  revisions={revisions}
                  syncModeLabel={dashboard?.syncStatus.mode ?? 'NATIVE_FORGE_SQL_REGISTRY'}
                  ownerTeamLabel={dashboard?.ownerContext.ownerTeamAri ?? envelope.ownerTeamAri}
                  headerTabs={deduplicatedInstrumentTabs}
                  onBindConfluencePage={handleBindConfluencePage}
                />
              )}
            </div>
          </div>
          </main>
        )}
      </div>

      {envelope ? (
        <CustomEnvelopeModal
          isOpen={isCustomEnvelopeOpen}
          envelope={envelope}
          onClose={() => setIsCustomEnvelopeOpen(false)}
          onCreateCustomEnvelope={handleCreateCustomEnvelope}
        />
      ) : null}

      {envelope ? (
        <BindWorkOrderModal
          isOpen={isBindModalOpen}
          envelope={envelope}
          existingWorkOrder={null}
          onClose={() => setIsBindModalOpen(false)}
          onBindWorkOrder={handleBindWorkOrder}
        />
      ) : null}

      {envelope ? (
        <PermitToWorkDrawer
          workOrder={activeDrawerWorkOrder}
          siteUrl={runtimeContext.siteUrl}
          envelope={envelope}
          assets={assets}
          peerWorkOrders={workOrders.filter((w) => w.issueKey !== ptwDrawerIssueKey)}
          onClose={() => setPtwDrawerIssueKey(null)}
          onApplySafeRemediation={handleApplyDrawerRemediation}
          onCreateCalibrationTask={handleCreateCalibrationTask}
          onIssuePermitCertificate={handleIssuePermitCertificate}
        />
      ) : null}

      <footer className="scada-footer">
        <div className="scada-footer-inner">
          <span>
            Deterministic Forge SQL enforces physical safety (&lt;100ms); Rovo &amp; MCP plan
            remediation with connected context.
          </span>
          <span className="tabular-telemetry">Zero-Egress Runs on Atlassian</span>
        </div>
      </footer>
    </div>
  );
}
