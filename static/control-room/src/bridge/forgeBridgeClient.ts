import {
  computeSemanticEventDigest,
  evaluateWorkOrderInterlock,
} from '../../../../src/engine/interlockEngine';
import {
  applyRemediationPlan,
  issuePermitToWorkCertificate,
  type PermitToWorkCertificate,
} from '../../../../src/engine/permitGenerator';
import {
  applySopDriftToBundle,
  buildPresetBundle,
  FIXED_SCENARIO_BASE_UTC,
  PRESET_SCENARIOS,
  type BuiltInPresetId,
  type PresetScenarioBundle,
} from '../../../../src/engine/seedScenario';
import { parsePhysicalQuantity } from '../../../../src/engine/units';
import {
  isReservedSyntheticSeedKey,
  mapEquipmentAssetRow,
  mapInterlockEventRow,
  mapSopEnvelopeRow,
  mapSopRevisionRow,
  mapWorkOrderInterlockRow,
  type EquipmentAsset,
  type IndustryPresetId,
  type InterlockEvent,
  type SopEnvelope,
  type SopRevision,
  type WorkOrderInterlock,
} from '../../../../src/sql/rowMappers';

export type ColorMode = 'light' | 'dark';
export type CockpitSurfaceMode = 'projectPage' | 'issuePanel';

export interface CockpitRuntimeContext {
  isForgeHost: boolean;
  surface: CockpitSurfaceMode;
  hostIssueKey: string | null;
  projectKey: string | null;
  siteUrl: string | null;
  initialTheme: ColorMode;
}

export interface CockpitDashboardState {
  activePreset: IndustryPresetId;
  envelope: SopEnvelope | null;
  revisions: SopRevision[];
  assets: EquipmentAsset[];
  workOrders: WorkOrderInterlock[];
  events: InterlockEvent[];
  syncStatus: {
    synced: boolean;
    mode: string;
  };
  ownerContext: {
    ownerTeamAri: string;
    source: string;
  };
}

export interface RovoOpenPayload {
  type: 'forge';
  agentName: 'Interlock Safety Advisor';
  agentKey: 'interlock-safety-advisor';
  prompt: string;
}

export interface RovoAdvisorTriggerResult {
  opened: boolean;
  mode: string;
  issueKey: string;
  payload: RovoOpenPayload;
}

export interface CreateCustomEnvelopeInput {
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

export interface BindWorkOrderRpcInput {
  issueKey: string;
  envelopeId?: string;
  summary?: string;
  boundSopVersion?: number;
  plannedCurrentA?: number;
  plannedVoltageKv?: number;
  plannedTempC?: number;
  windowStartUtc?: number;
  windowEndUtc?: number;
  holdsLotoLock?: boolean;
  isVirtual?: boolean;
  untrustedNotes?: string;
}

export interface CalibrationRemediationTaskResult {
  ok: boolean;
  created: boolean;
  blockedIssueKey: string;
  targetAssetId: string | null;
  remediationIssueKey: string | null;
  projectKey: string | null;
  mode: string;
  summary: string;
  state?: CockpitDashboardState;
}

export const isForgeIframe = (): boolean =>
  Boolean((globalThis as { __bridge?: unknown }).__bridge);

// ─── Standalone In-Memory Local Deterministic Engine Harness ─────────────────

interface LocalHarnessStore {
  activePreset: IndustryPresetId;
  bundles: Record<string, PresetScenarioBundle>;
  lastRemoteState: CockpitDashboardState | null;
  projectKey: string | null;
  forceEmpty: boolean;
  forceColdOnce: boolean;
  forceTwgLive: boolean;
  forceError: string | null;
}

const localStore: LocalHarnessStore = {
  activePreset: 'SUBSTATION_22KV',
  bundles: {
    SUBSTATION_22KV: buildPresetBundle('SUBSTATION_22KV', FIXED_SCENARIO_BASE_UTC),
    MEGAWATT_EV_1MW: buildPresetBundle('MEGAWATT_EV_1MW', FIXED_SCENARIO_BASE_UTC),
    PHARMA_AUTOCLAVE: buildPresetBundle('PHARMA_AUTOCLAVE', FIXED_SCENARIO_BASE_UTC),
  },
  lastRemoteState: null,
  projectKey: null,
  forceEmpty: false,
  forceColdOnce: false,
  forceTwgLive: false,
  forceError: null,
};

function fnv1aHex8(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function fitPk64(prefix: string, rawBody: string, maxLen = 64): string {
  const cleanBody = rawBody.replace(/[^A-Z0-9_-]/gi, '').toUpperCase() || '01';
  const candidate = `${prefix}${cleanBody}`;
  if (candidate.length <= maxLen) {
    return candidate;
  }
  const hash8 = fnv1aHex8(candidate);
  const availBodyLen = Math.max(1, maxLen - prefix.length - 1 - hash8.length);
  return `${prefix}${cleanBody.slice(0, availBodyLen)}-${hash8}`.slice(0, maxLen);
}

function fitPrimaryKey64(prefix: string, rawBody: string, maxLen = 64): string {
  const safeMax = Math.max(12, Math.min(64, Math.floor(maxLen)));
  const combined = `${prefix}${rawBody}`;
  if (combined.length <= safeMax) {
    return combined;
  }

  const hash8 = fnv1aHex8(combined);
  const availableBodyLen = safeMax - prefix.length - 9;
  if (availableBodyLen > 0) {
    const bodySlice = rawBody.slice(0, availableBodyLen).replace(/-+$/, '');
    if (bodySlice.length > 0) {
      return `${prefix}${bodySlice}-${hash8}`;
    }
  }

  if (prefix.length + 8 <= safeMax) {
    const sep =
      prefix.length > 0 && !prefix.endsWith('-') && prefix.length + 9 <= safeMax ? '-' : '';
    return `${prefix}${sep}${hash8}`;
  }

  return `${prefix.slice(0, Math.max(0, safeMax - 9))}-${hash8}`.slice(0, safeMax);
}

const BUILTIN_PRESET_IDS: readonly BuiltInPresetId[] = [
  'SUBSTATION_22KV',
  'MEGAWATT_EV_1MW',
  'PHARMA_AUTOCLAVE',
];

function buildReservedBuiltInAssetIds(): Set<string> {
  const reserved = new Set<string>();
  for (const presetId of BUILTIN_PRESET_IDS) {
    const bundle = buildPresetBundle(presetId, FIXED_SCENARIO_BASE_UTC);
    for (const isoId of bundle.envelope.requiredIsolations) {
      reserved.add(isoId.trim().toUpperCase());
    }
    for (const asset of bundle.assets) {
      reserved.add(asset.assetId.trim().toUpperCase());
    }
  }
  return reserved;
}

const RESERVED_BUILTIN_ASSET_IDS: ReadonlySet<string> = buildReservedBuiltInAssetIds();

export function inferPresetFromEnvelope(
  envelopeId?: string | null,
  fallback: BuiltInPresetId = 'SUBSTATION_22KV'
): BuiltInPresetId {
  const activeBuiltIn: BuiltInPresetId =
    localStore.activePreset !== 'CUSTOM' ? localStore.activePreset : fallback;
  const upper = String(envelopeId ?? '')
    .trim()
    .toUpperCase();
  if (!upper) {
    return activeBuiltIn;
  }
  if (/^(?:CUST|ENV-CUST)/.test(upper)) {
    return activeBuiltIn;
  }
  if (
    upper === 'ENV-EV-C01' ||
    upper === 'EV-PACK-LINE4' ||
    upper.startsWith('ENV-EV') ||
    upper.startsWith('EV')
  ) {
    return 'MEGAWATT_EV_1MW';
  }
  if (
    upper === 'ENV-PHARMA-A02' ||
    upper === 'PHARMA-AUTOCLAVE-02' ||
    upper.startsWith('ENV-PHARMA') ||
    upper.startsWith('ENV-GMP') ||
    upper.startsWith('PHARMA') ||
    upper.startsWith('GMP')
  ) {
    return 'PHARMA_AUTOCLAVE';
  }
  if (
    upper === 'ENV-SUB-B04' ||
    upper === 'SUB22-BAY04' ||
    upper.startsWith('ENV-SUB') ||
    upper.startsWith('SUB')
  ) {
    return 'SUBSTATION_22KV';
  }
  return activeBuiltIn;
}

export function resolveSurfaceFromSearchParams(params: URLSearchParams): CockpitSurfaceMode {
  const viewParam = (params.get('view') ?? '').trim();
  if (/^issue-?panel$/i.test(viewParam)) {
    return 'issuePanel';
  }
  if (/^(?:project-?page|cockpit|control-?room)$/i.test(viewParam)) {
    return 'projectPage';
  }
  const explicitSurface = (params.get('surface') ?? '').trim();
  if (/^issue-?panel$/i.test(explicitSurface)) {
    return 'issuePanel';
  }
  if (/^project-?page$/i.test(explicitSurface)) {
    return 'projectPage';
  }
  const moduleKey = (params.get('moduleKey') ?? '').trim();
  if (/issue-?panel/i.test(moduleKey)) {
    return 'issuePanel';
  }
  return 'projectPage';
}

function extractProjectKeyFromIssueKey(issueKey: string | null | undefined): string | null {
  const cleaned = String(issueKey ?? '')
    .trim()
    .toUpperCase();
  if (!cleaned || isReservedSyntheticSeedKey(cleaned)) {
    return null;
  }
  const match = cleaned.match(/^([A-Z][A-Z0-9_]{0,19})-\d+$/);
  return match ? match[1] : null;
}

function readQueryParams(): URLSearchParams {
  if (typeof window === 'undefined') {
    return new URLSearchParams();
  }
  return new URLSearchParams(window.location.search);
}

export function applyColorModeToDocument(mode: ColorMode): void {
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-color-mode', mode);
  }
}

export async function initializeBridgeContext(): Promise<CockpitRuntimeContext> {
  const params = readQueryParams();
  const stateOverride = params.get('state');
  if (stateOverride === 'empty') {
    localStore.forceEmpty = true;
  } else if (stateOverride === 'cold') {
    localStore.forceColdOnce = true;
  } else if (stateOverride === 'error') {
    localStore.forceError = 'Simulated Forge SQL telemetry timeout (ER_LOCK_WAIT_TIMEOUT).';
  }
  if (params.get('twg') === 'live') {
    localStore.forceTwgLive = true;
  }

  const forgeHost = isForgeIframe();

  if (forgeHost) {
    let surface: CockpitSurfaceMode = 'projectPage';
    let hostIssueKey: string | null = null;
    let projectKey: string | null = null;
    let siteUrl: string | null = null;
    let initialTheme: ColorMode = 'light';

    try {
      const bridge = await import('@forge/bridge');
      await bridge.view.theme.enable();
      const rawCtx = (await bridge.view.getContext()) as unknown as Record<string, unknown>;
      const ext =
        rawCtx?.extension && typeof rawCtx.extension === 'object'
          ? (rawCtx.extension as Record<string, unknown>)
          : {};
      const extType = typeof ext.type === 'string' ? ext.type : '';
      surface = extType === 'jira:issuePanel' ? 'issuePanel' : 'projectPage';

      const issueObj =
        ext.issue && typeof ext.issue === 'object'
          ? (ext.issue as Record<string, unknown>)
          : {};
      if (typeof issueObj.key === 'string' && issueObj.key.trim().length > 0) {
        hostIssueKey = issueObj.key.trim().toUpperCase();
      }
      const projectObj =
        ext.project && typeof ext.project === 'object'
          ? (ext.project as Record<string, unknown>)
          : {};
      if (typeof projectObj.key === 'string' && projectObj.key.trim().length > 0) {
        projectKey = projectObj.key.trim().toUpperCase();
      } else if (hostIssueKey && hostIssueKey.includes('-')) {
        projectKey = hostIssueKey.split('-')[0].trim().toUpperCase() || null;
      }
      if (typeof rawCtx?.siteUrl === 'string' && rawCtx.siteUrl.trim().length > 0) {
        siteUrl = rawCtx.siteUrl.trim().replace(/\/+$/, '');
      }

      const attr =
        typeof document !== 'undefined'
          ? document.documentElement.getAttribute('data-color-mode')
          : null;
      if (attr === 'dark' || attr === 'light') {
        initialTheme = attr;
      }
    } catch {
      // Safe fallback if bridge context read partially fails
    }

    localStore.projectKey = projectKey;

    return {
      isForgeHost: true,
      surface,
      hostIssueKey,
      projectKey,
      siteUrl,
      initialTheme,
    };
  }

  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-standalone-preview', 'true');
  }

  const surface: CockpitSurfaceMode = resolveSurfaceFromSearchParams(params);
  const hostIssueKey =
    surface === 'issuePanel'
      ? (params.get('issueKey') || 'WO-103').trim().toUpperCase()
      : null;
  const queryProjectKey = (params.get('projectKey') ?? '').trim().toUpperCase();
  const projectKey =
    queryProjectKey ||
    extractProjectKeyFromIssueKey(hostIssueKey ?? params.get('issueKey')) ||
    null;
  localStore.projectKey = projectKey;

  const queryTheme = params.get('theme');
  let resolvedTheme: ColorMode;
  if (queryTheme === 'dark' || queryTheme === 'light') {
    resolvedTheme = queryTheme;
  } else {
    const prefersDark =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    resolvedTheme = prefersDark ? 'dark' : 'light';
  }
  applyColorModeToDocument(resolvedTheme);

  return {
    isForgeHost: false,
    surface,
    hostIssueKey,
    projectKey,
    siteUrl: null,
    initialTheme: resolvedTheme,
  };
}

function bundleToDashboardState(
  presetKey: IndustryPresetId,
  bundle: PresetScenarioBundle | undefined,
  nullifyEnvelope = false
): CockpitDashboardState {
  const liveParams = readQueryParams();
  const twgLive = localStore.forceTwgLive || liveParams.get('twg') === 'live';
  const ownerSource = twgLive ? 'TEAMWORK_GRAPH' : 'FORGE_SQL_DETERMINISTIC';

  if (nullifyEnvelope) {
    return {
      activePreset: presetKey,
      envelope: null,
      revisions: [],
      assets: [],
      workOrders: [],
      events: [],
      syncStatus: {
        synced: false,
        mode: 'NATIVE_FORGE_SQL_REGISTRY',
      },
      ownerContext: {
        ownerTeamAri: 'ari:cloud:identity::team/ot-safety',
        source: ownerSource,
      },
    };
  }

  if (!bundle || localStore.forceEmpty) {
    return {
      activePreset: presetKey,
      envelope: bundle?.envelope ?? null,
      revisions: [],
      assets: [],
      workOrders: [],
      events: [],
      syncStatus: {
        synced: false,
        mode: 'NATIVE_FORGE_SQL_REGISTRY',
      },
      ownerContext: {
        ownerTeamAri: bundle?.envelope.ownerTeamAri ?? 'ari:cloud:identity::team/ot-safety',
        source: ownerSource,
      },
    };
  }

  return {
    activePreset: presetKey,
    envelope: bundle.envelope,
    revisions: bundle.revisions,
    assets: bundle.assets,
    workOrders: bundle.workOrders,
    events: bundle.events,
    syncStatus: {
      synced: Boolean(bundle.envelope.confluencePageId && /^\d+$/.test(bundle.envelope.confluencePageId)),
      mode:
        bundle.envelope.confluencePageId && /^\d+$/.test(bundle.envelope.confluencePageId)
          ? 'CONFLUENCE_PAGE_SYNCED'
          : 'NATIVE_FORGE_SQL_REGISTRY',
    },
    ownerContext: {
      ownerTeamAri: bundle.envelope.ownerTeamAri,
      source: ownerSource,
    },
  };
}

export function normalizeRemoteDashboardState(
  raw: unknown,
  requestedPreset?: IndustryPresetId
): CockpitDashboardState {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const unwrapped =
    root.state && typeof root.state === 'object'
      ? (root.state as Record<string, unknown>)
      : root;

  const rawEnvelopes = Array.isArray(unwrapped.envelopes) ? unwrapped.envelopes : [];
  const rawSingleEnvelope = unwrapped.envelope ?? rawEnvelopes[0] ?? null;
  const rawEnvRecord =
    rawSingleEnvelope && typeof rawSingleEnvelope === 'object'
      ? (rawSingleEnvelope as Record<string, unknown>)
      : null;
  const envelope = rawEnvRecord ? mapSopEnvelopeRow(rawEnvRecord) : null;

  const revisions = Array.isArray(unwrapped.revisions)
    ? unwrapped.revisions.map((r) => mapSopRevisionRow(r as Record<string, unknown>))
    : [];
  const assets = Array.isArray(unwrapped.assets)
    ? unwrapped.assets.map((a) => mapEquipmentAssetRow(a as Record<string, unknown>))
    : [];
  const workOrders = Array.isArray(unwrapped.workOrders)
    ? unwrapped.workOrders.map((w) => mapWorkOrderInterlockRow(w as Record<string, unknown>))
    : [];
  const events = Array.isArray(unwrapped.events)
    ? unwrapped.events.map((ev) => mapInterlockEventRow(ev as Record<string, unknown>))
    : [];

  const syncRaw =
    unwrapped.syncStatus && typeof unwrapped.syncStatus === 'object'
      ? (unwrapped.syncStatus as Record<string, unknown>)
      : null;
  const ownerRaw =
    unwrapped.ownerContext && typeof unwrapped.ownerContext === 'object'
      ? (unwrapped.ownerContext as Record<string, unknown>)
      : null;

  const fallbackBuiltIn: BuiltInPresetId =
    requestedPreset && requestedPreset !== 'CUSTOM'
      ? requestedPreset
      : localStore.activePreset !== 'CUSTOM'
        ? localStore.activePreset
        : 'SUBSTATION_22KV';
  const inferredBuiltIn = inferPresetFromEnvelope(envelope?.envelopeId, fallbackBuiltIn);

  let resolvedPreset: IndustryPresetId;
  if (!envelope) {
    resolvedPreset = requestedPreset ?? localStore.activePreset;
  } else if (
    requestedPreset === 'CUSTOM' ||
    /^(?:CUST|ENV-CUST)/i.test(envelope.envelopeId) ||
    rawEnvRecord?.industryPreset === 'CUSTOM' ||
    rawEnvRecord?.industry_preset === 'CUSTOM' ||
    rawEnvRecord?.preset_id === 'CUSTOM'
  ) {
    resolvedPreset = 'CUSTOM';
  } else if (envelope.industryPreset !== 'CUSTOM') {
    resolvedPreset = envelope.industryPreset;
  } else {
    resolvedPreset = inferredBuiltIn;
  }

  localStore.activePreset = resolvedPreset;

  const liveTwg =
    !isForgeIframe() && (localStore.forceTwgLive || readQueryParams().get('twg') === 'live');
  const normalized: CockpitDashboardState = {
    activePreset: resolvedPreset,
    envelope,
    revisions,
    assets,
    workOrders,
    events,
    syncStatus: {
      synced: Boolean(syncRaw?.synced),
      mode: typeof syncRaw?.mode === 'string' ? syncRaw.mode : 'NATIVE_FORGE_SQL_REGISTRY',
    },
    ownerContext: {
      ownerTeamAri:
        typeof ownerRaw?.ownerTeamAri === 'string'
          ? ownerRaw.ownerTeamAri
          : envelope?.ownerTeamAri ?? 'ari:cloud:identity::team/ot-safety',
      source: liveTwg
        ? 'TEAMWORK_GRAPH'
        : typeof ownerRaw?.source === 'string'
          ? ownerRaw.source
          : 'FORGE_SQL_FALLBACK',
    },
  };

  localStore.lastRemoteState = normalized;
  if (envelope) {
    const effectiveBuiltIn: BuiltInPresetId =
      resolvedPreset === 'CUSTOM' ? inferredBuiltIn : resolvedPreset;
    const baseMeta = PRESET_SCENARIOS[effectiveBuiltIn];
    const meta =
      resolvedPreset === 'CUSTOM'
        ? {
            ...baseMeta,
            envelopeId: envelope.envelopeId,
            siteCode: envelope.siteCode,
            title: envelope.title,
            initialMaxCurrentMa: envelope.maxCurrentMa,
            defaultDriftMaxCurrentMa: Math.round(envelope.maxCurrentMa * 0.85),
          }
        : baseMeta;

    const timelineStarts: number[] = [];
    for (const wo of workOrders) {
      if (Number.isFinite(wo.windowStartUtc) && wo.windowStartUtc > 0) {
        timelineStarts.push(wo.windowStartUtc);
      }
    }
    for (const asset of assets) {
      if (Number.isFinite(asset.lotoStartUtc) && asset.lotoStartUtc > 0) {
        timelineStarts.push(asset.lotoStartUtc);
      }
    }
    const baseTimeUtc =
      timelineStarts.length > 0
        ? Math.min(...timelineStarts)
        : Number.isFinite(envelope.updatedAtUtc) && envelope.updatedAtUtc > 0
          ? envelope.updatedAtUtc
          : FIXED_SCENARIO_BASE_UTC;

    localStore.bundles[resolvedPreset] = {
      presetId: resolvedPreset,
      meta,
      baseTimeUtc,
      envelope,
      revisions,
      assets,
      workOrders,
      events,
    };
  }

  return normalized;
}

async function forgeInvoke<T>(
  functionKey: string,
  payload: Record<string, unknown> = {}
): Promise<T> {
  const bridge = await import('@forge/bridge');
  const response = await bridge.invoke(functionKey, payload);
  return response as T;
}

export async function warmupSchema(): Promise<{ ok: boolean; mode: string }> {
  if (isForgeIframe()) {
    await forgeInvoke('warmupSchema', {});
    return { ok: true, mode: 'FORGE_SQL_TIDB' };
  }
  return { ok: true, mode: 'LOCAL_ENGINE_HARNESS' };
}

export async function getDashboardState(
  presetId?: IndustryPresetId,
  issueKey?: string
): Promise<CockpitDashboardState> {
  if (!isForgeIframe() && localStore.forceError) {
    const errText = localStore.forceError;
    localStore.forceError = null;
    throw new Error(errText);
  }

  if (isForgeIframe()) {
    const payload: Record<string, unknown> = {};
    if (presetId) {
      payload.presetId = presetId;
    }
    if (issueKey && issueKey.trim().length > 0) {
      payload.issueKey = issueKey.trim().toUpperCase();
    }
    const res = await forgeInvoke<unknown>('getDashboardState', payload);
    return normalizeRemoteDashboardState(res, presetId ?? localStore.activePreset);
  }

  if (localStore.forceColdOnce) {
    return bundleToDashboardState(presetId ?? localStore.activePreset, undefined, true);
  }

  const targetPreset = presetId ?? localStore.activePreset;
  localStore.activePreset = targetPreset;
  return bundleToDashboardState(targetPreset, localStore.bundles[targetPreset]);
}

export async function seedCrisis(
  presetId?: IndustryPresetId,
  projectKey?: string | null
): Promise<CockpitDashboardState> {
  const target = presetId ?? localStore.activePreset;
  localStore.forceEmpty = false;
  localStore.forceColdOnce = false;
  localStore.forceError = null;

  if (isForgeIframe()) {
    const effectivePreset: BuiltInPresetId = target === 'CUSTOM' ? 'SUBSTATION_22KV' : target;
    localStore.activePreset = effectivePreset;
    const effectiveProjectKey = projectKey ?? localStore.projectKey;
    const res = await forgeInvoke<unknown>('seedCrisis', {
      presetId: effectivePreset,
      ...(effectiveProjectKey ? { projectKey: effectiveProjectKey } : {}),
    });
    return normalizeRemoteDashboardState(res, effectivePreset);
  }

  if (target === 'CUSTOM' && localStore.bundles.CUSTOM) {
    const resetCustom: PresetScenarioBundle = {
      ...localStore.bundles.CUSTOM,
      workOrders: [],
    };
    localStore.bundles.CUSTOM = resetCustom;
    return bundleToDashboardState('CUSTOM', resetCustom);
  }

  const builtIn: BuiltInPresetId = target === 'CUSTOM' ? 'SUBSTATION_22KV' : target;
  localStore.activePreset = builtIn;
  localStore.bundles[builtIn] = buildPresetBundle(builtIn, FIXED_SCENARIO_BASE_UTC);
  return bundleToDashboardState(builtIn, localStore.bundles[builtIn]);
}

export async function switchPreset(
  presetId: BuiltInPresetId
): Promise<CockpitDashboardState> {
  localStore.forceEmpty = false;
  localStore.forceColdOnce = false;
  if (isForgeIframe()) {
    localStore.activePreset = presetId;
    const res = await forgeInvoke<unknown>('switchPreset', { presetId });
    return normalizeRemoteDashboardState(res, presetId);
  }

  localStore.activePreset = presetId;
  if (!localStore.bundles[presetId]) {
    localStore.bundles[presetId] = buildPresetBundle(presetId, FIXED_SCENARIO_BASE_UTC);
  }
  return bundleToDashboardState(presetId, localStore.bundles[presetId]);
}

export async function simulateSopDrift(
  envelopeId?: string,
  nextMaxCurrentMa?: number
): Promise<CockpitDashboardState> {
  if (isForgeIframe()) {
    const res = await forgeInvoke<unknown>('simulateSopDrift', {
      envelopeId,
      nextMaxCurrentMa,
    });
    return normalizeRemoteDashboardState(res, localStore.activePreset);
  }

  const currentKey = localStore.activePreset;
  const activeBundle =
    localStore.bundles[currentKey] ??
    buildPresetBundle('SUBSTATION_22KV', FIXED_SCENARIO_BASE_UTC);
  const drifted = applySopDriftToBundle(activeBundle, nextMaxCurrentMa);
  localStore.bundles[currentKey] = drifted;
  return bundleToDashboardState(currentKey, drifted);
}

export async function bindConfluencePage(
  envelopeId: string | undefined,
  confluencePageId: string | null
): Promise<CockpitDashboardState> {
  const trimmed = typeof confluencePageId === 'string' ? confluencePageId.trim() : '';
  const normalizedPageId = trimmed.length === 0 ? null : trimmed;
  if (normalizedPageId !== null && !/^\d{1,20}$/.test(normalizedPageId)) {
    throw new Error(
      'Numeric Confluence SOP Page ID must contain 1–20 digits (for example 98402104) or remain blank to unlink.'
    );
  }

  if (isForgeIframe()) {
    const res = await forgeInvoke<unknown>('bindConfluencePage', {
      envelopeId,
      confluencePageId: normalizedPageId,
    });
    return normalizeRemoteDashboardState(res, localStore.activePreset);
  }

  const cleanEnvId = typeof envelopeId === 'string' ? envelopeId.trim() : '';
  const matchedEntry =
    cleanEnvId.length > 0
      ? (Object.entries(localStore.bundles).find(
          ([, b]) => b?.envelope.envelopeId === cleanEnvId
        ) as [IndustryPresetId, PresetScenarioBundle] | undefined)
      : undefined;
  const targetKey: IndustryPresetId = matchedEntry ? matchedEntry[0] : localStore.activePreset;
  const activeBundle =
    matchedEntry?.[1] ??
    localStore.bundles[targetKey] ??
    buildPresetBundle('SUBSTATION_22KV', FIXED_SCENARIO_BASE_UTC);

  const updatedEnvelope: SopEnvelope = {
    ...activeBundle.envelope,
    confluencePageId: normalizedPageId,
    updatedAtUtc: activeBundle.baseTimeUtc,
  };
  const updatedBundle: PresetScenarioBundle = {
    ...activeBundle,
    envelope: updatedEnvelope,
  };
  localStore.activePreset = targetKey;
  localStore.bundles[targetKey] = updatedBundle;
  return bundleToDashboardState(targetKey, updatedBundle);
}

export async function createCustomEnvelope(
  input: CreateCustomEnvelopeInput
): Promise<CockpitDashboardState> {
  const maxCurrentMa = parsePhysicalQuantity(`${input.maxCurrentA} A`).value;
  const minVoltageMv = parsePhysicalQuantity(`${input.minVoltageKv} kV`).value;
  const maxVoltageMv = parsePhysicalQuantity(`${input.maxVoltageKv} kV`).value;
  const minTempCentiC = parsePhysicalQuantity(`${input.minTempC} C`).value;
  const maxTempCentiC = parsePhysicalQuantity(`${input.maxTempC} C`).value;
  const cooldownMs = Math.max(0, Math.round(input.cooldownMinutes * 60_000));
  const rawSiteCode =
    String(input.siteCode ?? 'BAY-CUSTOM-09')
      .trim()
      .toUpperCase() || 'BAY-CUSTOM-09';
  const rawSlug =
    rawSiteCode
      .replace(/[^A-Z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'CUSTOM-09';
  const reservedBuiltInAssetIds = RESERVED_BUILTIN_ASSET_IDS;
  const deduplicatedIsolations = Array.from(
    new Set(
      input.requiredIsolationsCsv
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0)
        .map((rawId) => {
          const id = rawId.startsWith('ASSET-')
            ? fitPrimaryKey64('ASSET-', fitPk64('', rawId.slice('ASSET-'.length), 64), 64)
            : fitPk64('', rawId, 64);
          if (reservedBuiltInAssetIds.has(id.toUpperCase())) {
            return fitPrimaryKey64(
              'ASSET-',
              `${rawSlug.slice(0, 16)}-${id.replace(/^ASSET-/i, '')}`,
              64
            );
          }
          return id;
        })
    )
  );
  const trimmedPageId = (input.confluencePageId ?? '').trim();
  const confluencePageId = /^\d+$/.test(trimmedPageId) ? trimmedPageId : null;

  if (isForgeIframe()) {
    localStore.activePreset = 'CUSTOM';
    const res = await forgeInvoke<unknown>('createCustomEnvelope', {
      siteCode: input.siteCode,
      title: input.title,
      maxCurrentMa,
      minVoltageMv,
      maxVoltageMv,
      minTempCentiC,
      maxTempCentiC,
      sensorTolerancePct: input.sensorTolerancePct,
      cooldownMs,
      requiredIsolations: deduplicatedIsolations,
      confluencePageId,
    });
    return normalizeRemoteDashboardState(res, 'CUSTOM');
  }

  const t0 = FIXED_SCENARIO_BASE_UTC;
  const envelopeId = fitPk64('ENV-CUST-', input.siteCode || '01', 36);
  const existingCustom =
    localStore.bundles.CUSTOM?.envelope.envelopeId === envelopeId
      ? localStore.bundles.CUSTOM
      : null;
  const nextSopVersion = existingCustom
    ? existingCustom.envelope.sopVersion + 1
    : 1;
  const requiredIsolations =
    deduplicatedIsolations.length > 0 ? deduplicatedIsolations : ['ASSET-CUST-CB1'];
  const customEnvelope: SopEnvelope = {
    envelopeId,
    siteCode: input.siteCode.trim().toUpperCase().slice(0, 48) || 'BAY-CUSTOM-09',
    title: input.title,
    industryPreset: 'CUSTOM',
    sopVersion: nextSopVersion,
    maxCurrentMa,
    minVoltageMv,
    maxVoltageMv,
    minTempCentiC,
    maxTempCentiC,
    tempToleranceFloorCentiC: 100,
    sensorTolerancePct: input.sensorTolerancePct,
    cooldownMs,
    requiredIsolations,
    ownerTeamAri: 'ari:cloud:identity::team/custom-ot-envelope-owners',
    confluencePageId,
    updatedAtUtc: t0,
  };

  const priorAssetById = new Map(
    (existingCustom
      ? existingCustom.assets.filter((a) => a.envelopeId === envelopeId)
      : []
    ).map((a) => [a.assetId, a] as const)
  );

  const assets: EquipmentAsset[] = requiredIsolations.map((assetId, idx) => {
    const prevAsset = priorAssetById.get(assetId);
    return {
      assetId,
      envelopeId,
      assetName: `${customEnvelope.siteCode} Isolation Point ${idx + 1} (${assetId})`,
      assetRole: idx === 0 ? 'BREAKER' : 'EARTH_SWITCH',
      isIsolated: prevAsset ? prevAsset.isIsolated : true,
      lotoLockActive: prevAsset ? prevAsset.lotoLockActive : false,
      lotoHolderWo: prevAsset ? prevAsset.lotoHolderWo : null,
      lotoStartUtc: prevAsset ? prevAsset.lotoStartUtc : 0,
      lotoEndUtc: prevAsset ? prevAsset.lotoEndUtc : 0,
      calibrationCertId: prevAsset
        ? prevAsset.calibrationCertId
        : fitPk64('CAL-2026-', assetId, 64),
      calibrationExpiresAtUtc: prevAsset
        ? prevAsset.calibrationExpiresAtUtc
        : t0 + 30 * 86_400_000,
      updatedAtUtc: t0,
    };
  });

  const revision: SopRevision = {
    revisionId: fitPk64('REV-', `${envelopeId}-V${nextSopVersion}`, 64),
    envelopeId,
    sopVersion: nextSopVersion,
    maxCurrentMa,
    changeReason: existingCustom
      ? `Updated custom operating envelope (${input.maxCurrentA.toFixed(1)} A max, SOP v${nextSopVersion})`
      : `Created custom operating envelope (${input.maxCurrentA.toFixed(1)} A max)`,
    changedBy: 'control-room-operator',
    sourceMode: confluencePageId ? 'CONFLUENCE_PAGE_SYNCED' : 'NATIVE_FORGE_SQL_REGISTRY',
    createdAtUtc: t0,
  };

  const existingBoundWorkOrders = existingCustom
    ? existingCustom.workOrders.filter((w) => w.envelopeId === envelopeId)
    : [];
  const reEvaluatedWorkOrders: WorkOrderInterlock[] = existingBoundWorkOrders.map(
    (wo) => {
      const evalRes = evaluateWorkOrderInterlock({
        workOrder: wo,
        envelope: customEnvelope,
        assets,
        peerWorkOrders: existingBoundWorkOrders.filter(
          (p) => p.issueKey !== wo.issueKey
        ),
        evaluationTimeUtc: wo.windowStartUtc,
      });
      const revokePtw =
        evalRes.verdict !== 'CLEAR_TO_ENERGIZE' ||
        evalRes.promptInjectionDetected;
      const digest = computeSemanticEventDigest(
        wo.issueKey,
        'SOP_DRIFT_REEVAL',
        wo.boundSopVersion,
        evalRes.verdict
      );
      return {
        ...wo,
        verdict: evalRes.verdict,
        reasons: evalRes.reasons,
        permitCertId: revokePtw ? null : wo.permitCertId,
        permitSha256: revokePtw ? null : wo.permitSha256,
        lastEventDigest: digest,
        updatedAtUtc: t0,
      };
    }
  );

  const customBundle: PresetScenarioBundle = {
    presetId: 'CUSTOM',
    meta: {
      ...PRESET_SCENARIOS.SUBSTATION_22KV,
      envelopeId,
      siteCode: customEnvelope.siteCode,
      title: customEnvelope.title,
      initialMaxCurrentMa: maxCurrentMa,
      defaultDriftMaxCurrentMa: Math.round(maxCurrentMa * 0.85),
    },
    baseTimeUtc: t0,
    envelope: customEnvelope,
    revisions: existingCustom ? [revision, ...existingCustom.revisions] : [revision],
    assets,
    workOrders: reEvaluatedWorkOrders,
    events: existingCustom ? existingCustom.events : [],
  };

  localStore.activePreset = 'CUSTOM';
  localStore.bundles.CUSTOM = customBundle;
  return bundleToDashboardState('CUSTOM', customBundle);
}

export async function bindWorkOrder(
  input: BindWorkOrderRpcInput
): Promise<CockpitDashboardState> {
  const normalizedIssueKey = input.issueKey.trim().toUpperCase();
  const hasExplicitCurrent =
    input.plannedCurrentA !== undefined && Number.isFinite(input.plannedCurrentA);
  const hasExplicitVoltage =
    input.plannedVoltageKv !== undefined && Number.isFinite(input.plannedVoltageKv);
  const hasExplicitTemp =
    input.plannedTempC !== undefined && Number.isFinite(input.plannedTempC);

  if (isForgeIframe()) {
    const payload: Record<string, unknown> = {
      issueKey: normalizedIssueKey,
      envelopeId: input.envelopeId,
      summary: input.summary,
      isVirtual: input.isVirtual ?? isReservedSyntheticSeedKey(normalizedIssueKey),
    };
    if (input.boundSopVersion !== undefined) {
      payload.boundSopVersion = input.boundSopVersion;
    }
    if (input.holdsLotoLock !== undefined) {
      payload.holdsLotoLock = input.holdsLotoLock;
    }
    if (input.untrustedNotes !== undefined) {
      payload.untrustedNotes = input.untrustedNotes;
    }
    if (hasExplicitCurrent) {
      payload.plannedCurrentMa = parsePhysicalQuantity(`${input.plannedCurrentA} A`).value;
    }
    if (hasExplicitVoltage) {
      payload.plannedVoltageMv = parsePhysicalQuantity(`${input.plannedVoltageKv} kV`).value;
    }
    if (hasExplicitTemp) {
      payload.plannedTempCentiC = parsePhysicalQuantity(`${input.plannedTempC} C`).value;
    }
    if (input.windowStartUtc !== undefined) {
      payload.windowStartUtc = input.windowStartUtc;
    }
    if (input.windowEndUtc !== undefined) {
      payload.windowEndUtc = input.windowEndUtc;
    }
    const res = await forgeInvoke<unknown>('bindWorkOrder', payload);
    return normalizeRemoteDashboardState(res, localStore.activePreset);
  }

  const cleanEnvId = typeof input.envelopeId === 'string' ? input.envelopeId.trim() : '';
  const matchedEntry =
    cleanEnvId.length > 0
      ? (Object.entries(localStore.bundles).find(
          ([, b]) => b?.envelope.envelopeId === cleanEnvId
        ) as [IndustryPresetId, PresetScenarioBundle] | undefined)
      : undefined;
  const targetPresetKey: IndustryPresetId = matchedEntry
    ? matchedEntry[0]
    : localStore.activePreset;
  const activeBundle =
    matchedEntry?.[1] ??
    localStore.bundles[targetPresetKey] ??
    localStore.bundles.SUBSTATION_22KV;
  const envelope = activeBundle.envelope;

  const plannedCurrentMa = hasExplicitCurrent
    ? parsePhysicalQuantity(`${input.plannedCurrentA} A`).value
    : Math.round(envelope.maxCurrentMa * 0.72);
  const plannedVoltageMv = hasExplicitVoltage
    ? parsePhysicalQuantity(`${input.plannedVoltageKv} kV`).value
    : Math.round((envelope.minVoltageMv + envelope.maxVoltageMv) / 2);
  const plannedTempCentiC = hasExplicitTemp
    ? parsePhysicalQuantity(`${input.plannedTempC} C`).value
    : Math.round((envelope.minTempCentiC + envelope.maxTempCentiC) / 2);

  const peerWorkOrders = activeBundle.workOrders.filter(
    (w) => w.issueKey.toUpperCase() !== normalizedIssueKey
  );
  const existingWo =
    activeBundle.workOrders.find((w) => w.issueKey.toUpperCase() === normalizedIssueKey) ?? null;
  const existingSameEnvWo =
    existingWo && existingWo.envelopeId === envelope.envelopeId ? existingWo : null;

  let maxActiveLotoEndUtc = 0;
  for (const a of activeBundle.assets) {
    if (
      a.lotoLockActive &&
      a.lotoEndUtc > 0 &&
      (!a.lotoHolderWo || a.lotoHolderWo.toUpperCase() !== normalizedIssueKey)
    ) {
      maxActiveLotoEndUtc = Math.max(maxActiveLotoEndUtc, a.lotoEndUtc);
    }
  }
  for (const peer of peerWorkOrders) {
    if (peer.holdsLotoLock && peer.windowEndUtc > 0) {
      maxActiveLotoEndUtc = Math.max(maxActiveLotoEndUtc, peer.windowEndUtc);
    }
  }

  const peerStarts = peerWorkOrders
    .filter((w) => Number.isFinite(w.windowStartUtc) && w.windowStartUtc > 0)
    .map((w) => w.windowStartUtc);
  const anchorUtc =
    peerStarts.length > 0
      ? Math.min(...peerStarts)
      : Number.isFinite(envelope.updatedAtUtc) && envelope.updatedAtUtc > 0
        ? envelope.updatedAtUtc
        : activeBundle.baseTimeUtc;

  const defaultWindowStartUtc =
    maxActiveLotoEndUtc > 0
      ? maxActiveLotoEndUtc + envelope.cooldownMs + 1_800_000
      : anchorUtc + 3 * 3_600_000;
  const windowStartUtc =
    input.windowStartUtc !== undefined &&
    Number.isFinite(input.windowStartUtc) &&
    input.windowStartUtc > 0
      ? input.windowStartUtc
      : input.windowStartUtc === undefined &&
          existingSameEnvWo &&
          Number.isFinite(existingSameEnvWo.windowStartUtc) &&
          existingSameEnvWo.windowStartUtc > 0
        ? existingSameEnvWo.windowStartUtc
        : defaultWindowStartUtc;
  const windowEndUtc =
    input.windowEndUtc !== undefined &&
    Number.isFinite(input.windowEndUtc) &&
    input.windowEndUtc > windowStartUtc
      ? input.windowEndUtc
      : input.windowEndUtc === undefined &&
          existingSameEnvWo &&
          Number.isFinite(existingSameEnvWo.windowEndUtc) &&
          existingSameEnvWo.windowEndUtc > windowStartUtc
        ? existingSameEnvWo.windowEndUtc
        : windowStartUtc + 3_600_000;
  const boundSopVersion =
    input.boundSopVersion !== undefined && Number.isFinite(input.boundSopVersion)
      ? Math.round(input.boundSopVersion)
      : input.boundSopVersion === undefined &&
          existingSameEnvWo &&
          Number.isFinite(existingSameEnvWo.boundSopVersion) &&
          existingSameEnvWo.boundSopVersion > 0
        ? Math.round(existingSameEnvWo.boundSopVersion)
        : envelope.sopVersion;

  const workOrderId =
    existingSameEnvWo?.workOrderId ??
    existingWo?.workOrderId ??
    fitPk64('WO-BIND-', `${envelope.envelopeId}-${normalizedIssueKey}`, 64);

  const candidate = {
    workOrderId,
    issueKey: normalizedIssueKey,
    envelopeId: envelope.envelopeId,
    summary: (
      String(input.summary ?? '').trim() ||
      existingSameEnvWo?.summary ||
      `Bound switching work order ${normalizedIssueKey}`
    ).slice(0, 512),
    boundSopVersion,
    plannedCurrentMa,
    plannedVoltageMv,
    plannedTempCentiC,
    windowStartUtc,
    windowEndUtc,
    holdsLotoLock:
      input.holdsLotoLock !== undefined
        ? Boolean(input.holdsLotoLock)
        : (existingSameEnvWo?.holdsLotoLock ?? false),
    isVirtual:
      input.isVirtual ?? existingSameEnvWo?.isVirtual ?? !isForgeIframe(),
    untrustedNotes:
      input.untrustedNotes === undefined ||
      (String(input.untrustedNotes).trim().length === 0 &&
        Boolean(existingSameEnvWo?.untrustedNotes?.trim()))
        ? (existingSameEnvWo?.untrustedNotes ?? '')
        : String(input.untrustedNotes),
  };

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: candidate,
    envelope,
    assets: activeBundle.assets,
    peerWorkOrders,
    evaluationTimeUtc: windowStartUtc,
  });

  const digest = computeSemanticEventDigest(
    candidate.issueKey,
    'BOUND',
    candidate.boundSopVersion,
    evaluation.verdict
  );

  const boundRecord: WorkOrderInterlock = {
    ...candidate,
    verdict: evaluation.verdict,
    reasons: evaluation.reasons,
    permitCertId: null,
    permitSha256: null,
    lastEventDigest: digest,
    updatedAtUtc: activeBundle.baseTimeUtc,
  };

  const nextWorkOrders = existingWo
    ? activeBundle.workOrders.map((w) =>
        w.issueKey.toUpperCase() === normalizedIssueKey ? boundRecord : w
      )
    : [...activeBundle.workOrders, boundRecord];

  const updatedBundle: PresetScenarioBundle = {
    ...activeBundle,
    workOrders: nextWorkOrders,
    events: [
      {
        eventId: fitPk64('EVT-BIND-', `${boundRecord.issueKey}-${Date.now()}`, 64),
        issueKey: boundRecord.issueKey,
        envelopeId: envelope.envelopeId,
        eventType: 'WORK_ORDER_BOUND',
        verdict: evaluation.verdict,
        semanticDigest: digest,
        detailJson: JSON.stringify({ reasons: evaluation.reasons }),
        createdAtUtc: activeBundle.baseTimeUtc,
      },
      ...activeBundle.events,
    ],
  };

  localStore.activePreset = targetPresetKey;
  localStore.bundles[targetPresetKey] = updatedBundle;
  return bundleToDashboardState(targetPresetKey, updatedBundle);
}

export async function quickBindIssueToActiveEnvelope(
  issueKey: string,
  envelope: SopEnvelope
): Promise<CockpitDashboardState> {
  const safeCurrentA = Math.max(1, Math.round((envelope.maxCurrentMa / 1000) * 0.72));
  const midpointKv = Number(
    ((envelope.minVoltageMv + envelope.maxVoltageMv) / 2 / 1_000_000).toFixed(2)
  );
  const midpointTempC = Number(
    ((envelope.minTempCentiC + envelope.maxTempCentiC) / 2 / 100).toFixed(1)
  );

  return bindWorkOrder({
    issueKey: issueKey.trim().toUpperCase(),
    envelopeId: envelope.envelopeId,
    summary: `Field Switching & Safety Interlock Verification (${issueKey.trim().toUpperCase()})`,
    plannedCurrentA: safeCurrentA,
    plannedVoltageKv: midpointKv,
    plannedTempC: midpointTempC,
  });
}

const TRAILING_FAULT_SUMMARY_PAREN_RE =
  /\s*\([^)]*(?:\bLOTO\b|\bOverlap\b|\bBreach\b|\bExpired\b|\bDrift\b|\+\s*LOTO)[^)]*\)\s*$/i;

export function refreshSummaryAfterRemediation(
  summary: string,
  deratedCurrentMa: number
): string {
  const safeAmps = Number.isFinite(deratedCurrentMa) ? (deratedCurrentMa / 1000).toFixed(1) : '0.0';
  return summary.replace(
    TRAILING_FAULT_SUMMARY_PAREN_RE,
    ` (Derated ${safeAmps} A · Post-Cooldown Clear)`
  );
}

export async function applySafeRemediation(
  issueKey: string,
  envelopeId?: string
): Promise<CockpitDashboardState> {
  const normalizedKey = issueKey.trim().toUpperCase();
  if (isForgeIframe()) {
    const raw = await forgeInvoke<unknown>('applySafeRemediation', {
      issueKey: normalizedKey,
      envelopeId,
    });
    return normalizeRemoteDashboardState(raw, localStore.activePreset);
  }

  const activeBundle =
    localStore.bundles[localStore.activePreset] ??
    localStore.bundles.SUBSTATION_22KV;
  const targetWo = activeBundle.workOrders.find(
    (w) => w.issueKey.toUpperCase() === normalizedKey
  );
  if (!targetWo) {
    throw new Error(`Work order ${normalizedKey} not found in active envelope.`);
  }

  const peerWos = activeBundle.workOrders.filter(
    (w) => w.issueKey.toUpperCase() !== normalizedKey
  );
  const remediated = applyRemediationPlan({
    workOrder: targetWo,
    envelope: activeBundle.envelope,
    assets: activeBundle.assets,
    peerWorkOrders: peerWos,
    evaluationTimeUtc: activeBundle.baseTimeUtc,
  });

  const refreshedSummary = !targetWo.holdsLotoLock
    ? refreshSummaryAfterRemediation(targetWo.summary, remediated.workOrder.plannedCurrentMa)
    : targetWo.summary;

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: remediated.workOrder,
    envelope: activeBundle.envelope,
    assets: remediated.assets,
    peerWorkOrders: peerWos,
    evaluationTimeUtc: remediated.workOrder.windowStartUtc,
  });

  const digest = computeSemanticEventDigest(
    targetWo.issueKey,
    'SAFE_REMEDIATION_APPLIED',
    remediated.workOrder.boundSopVersion,
    evaluation.verdict
  );

  const updatedWorkOrder: WorkOrderInterlock = {
    ...targetWo,
    summary: refreshedSummary,
    boundSopVersion: remediated.workOrder.boundSopVersion,
    plannedCurrentMa: remediated.workOrder.plannedCurrentMa,
    plannedVoltageMv: remediated.workOrder.plannedVoltageMv,
    plannedTempCentiC: remediated.workOrder.plannedTempCentiC,
    windowStartUtc: remediated.workOrder.windowStartUtc,
    windowEndUtc: remediated.workOrder.windowEndUtc,
    verdict: evaluation.verdict,
    reasons: evaluation.reasons,
    permitCertId: null,
    permitSha256: null,
    lastEventDigest: digest,
    updatedAtUtc: activeBundle.baseTimeUtc,
  };

  const updatedBundle: PresetScenarioBundle = {
    ...activeBundle,
    assets: remediated.assets,
    workOrders: activeBundle.workOrders.map((w) =>
      w.issueKey.toUpperCase() === normalizedKey ? updatedWorkOrder : w
    ),
    events: [
      {
        eventId: fitPk64('EVT-REM-', `${targetWo.issueKey}-${Date.now()}`, 64),
        issueKey: targetWo.issueKey,
        envelopeId: activeBundle.envelope.envelopeId,
        eventType: 'SAFE_REMEDIATION_APPLIED',
        verdict: evaluation.verdict,
        semanticDigest: digest,
        detailJson: JSON.stringify({
          actionsSummary: remediated.plan.actionsSummary,
        }),
        createdAtUtc: activeBundle.baseTimeUtc,
      },
      ...activeBundle.events,
    ],
  };

  localStore.bundles[localStore.activePreset] = updatedBundle;
  return bundleToDashboardState(localStore.activePreset, updatedBundle);
}

export async function applyRemediationAndIssuePtw(
  issueKey: string,
  envelopeId?: string
): Promise<{
  state: CockpitDashboardState;
  workOrder: WorkOrderInterlock;
  certificate: PermitToWorkCertificate;
}> {
  if (isForgeIframe()) {
    const raw = await forgeInvoke<Record<string, unknown>>('applyRemediationAndIssuePtw', {
      issueKey,
      envelopeId,
    });
    const state = normalizeRemoteDashboardState(raw, localStore.activePreset);
    const cert = raw.certificate as PermitToWorkCertificate;
    const matchedWo =
      state.workOrders.find((w) => w.issueKey === issueKey) ??
      mapWorkOrderInterlockRow(raw.workOrder as Record<string, unknown>);
    return {
      state,
      workOrder: matchedWo,
      certificate: cert,
    };
  }

  const normalizedKey = issueKey.trim().toUpperCase();
  const activeBundle =
    localStore.bundles[localStore.activePreset] ??
    localStore.bundles.SUBSTATION_22KV;
  const targetWo = activeBundle.workOrders.find(
    (w) => w.issueKey.toUpperCase() === normalizedKey
  );
  if (!targetWo) {
    throw new Error(`Work order ${normalizedKey} not found in active envelope.`);
  }

  const peerWos = activeBundle.workOrders.filter(
    (w) => w.issueKey.toUpperCase() !== normalizedKey
  );
  const remediated = applyRemediationPlan({
    workOrder: targetWo,
    envelope: activeBundle.envelope,
    assets: activeBundle.assets,
    peerWorkOrders: peerWos,
    evaluationTimeUtc: activeBundle.baseTimeUtc,
  });

  const refreshedSummary = !targetWo.holdsLotoLock
    ? refreshSummaryAfterRemediation(targetWo.summary, remediated.workOrder.plannedCurrentMa)
    : targetWo.summary;

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: remediated.workOrder,
    envelope: activeBundle.envelope,
    assets: remediated.assets,
    peerWorkOrders: peerWos,
    evaluationTimeUtc: remediated.workOrder.windowStartUtc,
  });

  const certificate = issuePermitToWorkCertificate({
    workOrder: remediated.workOrder,
    envelope: activeBundle.envelope,
    evaluation,
    assets: remediated.assets,
    issuedAtUtc: activeBundle.baseTimeUtc,
  });

  const digest = computeSemanticEventDigest(
    issueKey,
    'PTW_ISSUED',
    remediated.workOrder.boundSopVersion,
    'CLEAR_TO_ENERGIZE'
  );

  const updatedWorkOrder: WorkOrderInterlock = {
    ...targetWo,
    summary: refreshedSummary,
    boundSopVersion: remediated.workOrder.boundSopVersion,
    plannedCurrentMa: remediated.workOrder.plannedCurrentMa,
    plannedVoltageMv: remediated.workOrder.plannedVoltageMv,
    plannedTempCentiC: remediated.workOrder.plannedTempCentiC,
    windowStartUtc: remediated.workOrder.windowStartUtc,
    windowEndUtc: remediated.workOrder.windowEndUtc,
    verdict: 'CLEAR_TO_ENERGIZE',
    reasons: [],
    permitCertId: certificate.certId,
    permitSha256: certificate.sha256,
    lastEventDigest: digest,
    updatedAtUtc: activeBundle.baseTimeUtc,
  };

  const updatedBundle: PresetScenarioBundle = {
    ...activeBundle,
    assets: remediated.assets,
    workOrders: activeBundle.workOrders.map((w) =>
      w.issueKey.toUpperCase() === normalizedKey ? updatedWorkOrder : w
    ),
    events: [
      {
        eventId: fitPk64('EVT-PTW-', `${issueKey}-${certificate.certId}`, 64),
        issueKey,
        envelopeId: activeBundle.envelope.envelopeId,
        eventType: 'PTW_CERTIFICATE_ISSUED',
        verdict: 'CLEAR_TO_ENERGIZE',
        semanticDigest: digest,
        detailJson: JSON.stringify({
          certId: certificate.certId,
          sha256: certificate.sha256,
        }),
        createdAtUtc: activeBundle.baseTimeUtc,
      },
      ...activeBundle.events,
    ],
  };

  localStore.bundles[localStore.activePreset] = updatedBundle;
  return {
    state: bundleToDashboardState(localStore.activePreset, updatedBundle),
    workOrder: updatedWorkOrder,
    certificate,
  };
}

export async function issuePtwForClearWorkOrder(
  issueKey: string,
  envelopeId?: string
): Promise<{
  state: CockpitDashboardState;
  workOrder: WorkOrderInterlock;
  certificate: PermitToWorkCertificate;
}> {
  return applyRemediationAndIssuePtw(issueKey, envelopeId);
}

export const issuePermitCertificate = applyRemediationAndIssuePtw;

export async function createCalibrationRemediationTask(
  issueKey: string,
  assetId?: string,
  projectKey?: string | null
): Promise<CalibrationRemediationTaskResult> {
  const normalizedKey = issueKey.trim().toUpperCase();
  const effectiveProjectKey =
    (projectKey ?? localStore.projectKey ?? extractProjectKeyFromIssueKey(normalizedKey)) || null;

  if (isForgeIframe()) {
    const payload: Record<string, unknown> = {
      issueKey: normalizedKey,
    };
    if (assetId) {
      payload.assetId = assetId;
    }
    if (effectiveProjectKey) {
      payload.projectKey = effectiveProjectKey;
    }
    const raw = await forgeInvoke<Record<string, unknown>>(
      'createCalibrationRemediationTask',
      payload
    );
    const remoteState =
      raw?.state && typeof raw.state === 'object'
        ? normalizeRemoteDashboardState(raw.state, localStore.activePreset)
        : undefined;
    const ok = raw?.ok !== undefined ? Boolean(raw.ok) : true;
    const created = raw?.created !== undefined ? Boolean(raw.created) : ok;
    return {
      ok,
      created,
      blockedIssueKey:
        typeof raw?.blockedIssueKey === 'string' ? raw.blockedIssueKey : normalizedKey,
      targetAssetId: typeof raw?.targetAssetId === 'string' ? raw.targetAssetId : assetId ?? null,
      remediationIssueKey:
        typeof raw?.remediationIssueKey === 'string' ? raw.remediationIssueKey : null,
      projectKey: typeof raw?.projectKey === 'string' ? raw.projectKey : effectiveProjectKey,
      mode: typeof raw?.mode === 'string' ? raw.mode : 'JIRA_CREATED',
      summary: typeof raw?.summary === 'string' ? raw.summary : 'Calibration remediation created.',
      ...(remoteState ? { state: remoteState } : {}),
    };
  }

  const activeBundle =
    localStore.bundles[localStore.activePreset] ??
    localStore.bundles.SUBSTATION_22KV;
  const targetAsset =
    (assetId ? activeBundle.assets.find((a) => a.assetId === assetId) : undefined) ??
    activeBundle.assets[activeBundle.assets.length - 1] ??
    null;
  const targetAssetId = targetAsset?.assetId ?? assetId ?? 'ASSET-REL-204';
  const remediationIssueKey = effectiveProjectKey
    ? `${effectiveProjectKey}-CAL`
    : `CAL-${targetAssetId.replace(/[^A-Z0-9]/gi, '').slice(-6) || '204'}`;
  const summary = `Metrology Recalibration Required: ${targetAssetId} blocking ${normalizedKey}`;
  const matchedWo = activeBundle.workOrders.find(
    (w) => w.issueKey.toUpperCase() === normalizedKey
  );
  const eventVerdict = matchedWo?.verdict ?? 'HOLD_CALIBRATION';
  const eventSopVersion = matchedWo?.boundSopVersion ?? activeBundle.envelope.sopVersion;
  const digest = computeSemanticEventDigest(
    normalizedKey,
    'CALIBRATION_REMEDIATION_CREATED',
    eventSopVersion,
    eventVerdict
  );
  const calibrationEvent: InterlockEvent = {
    eventId: fitPk64('EVT-CAL-', `${normalizedKey}-${targetAssetId}-${Date.now()}`, 64),
    issueKey: normalizedKey,
    envelopeId: activeBundle.envelope.envelopeId,
    eventType: 'CALIBRATION_REMEDIATION_CREATED',
    verdict: eventVerdict,
    semanticDigest: digest,
    detailJson: JSON.stringify({
      targetAssetId,
      remediationIssueKey,
      mode: 'STANDALONE_CALIBRATION_TASK',
    }),
    createdAtUtc: activeBundle.baseTimeUtc,
  };
  const updatedBundle: PresetScenarioBundle = {
    ...activeBundle,
    events: [calibrationEvent, ...activeBundle.events],
  };
  localStore.bundles[localStore.activePreset] = updatedBundle;

  return {
    ok: true,
    created: true,
    blockedIssueKey: normalizedKey,
    targetAssetId,
    remediationIssueKey,
    projectKey: effectiveProjectKey,
    mode: 'STANDALONE_CALIBRATION_TASK',
    summary,
    state: bundleToDashboardState(localStore.activePreset, updatedBundle),
  };
}

export async function openRovoSafetyAdvisor(
  workOrder: WorkOrderInterlock,
  envelope: SopEnvelope,
  projectKey?: string | null
): Promise<RovoAdvisorTriggerResult> {
  const effectiveProjectKey =
    (projectKey ?? localStore.projectKey ?? extractProjectKeyFromIssueKey(workOrder.issueKey)) ||
    null;
  const reasonsList =
    workOrder.reasons.length > 0 ? workOrder.reasons.join(', ') : workOrder.verdict;
  const projectSuffix = effectiveProjectKey ? ` Target Jira projectKey: ${effectiveProjectKey}.` : '';
  const prompt = `Evaluate safety interlock status on ${workOrder.issueKey} (${workOrder.summary}) at ${envelope.siteCode} under SOP v${envelope.sopVersion}. Active state: ${reasonsList}.${projectSuffix} Verify safe non-conflicting switching window and operating parameters without waiving LOTO locks.`;

  const payload: RovoOpenPayload = {
    type: 'forge',
    agentName: 'Interlock Safety Advisor',
    agentKey: 'interlock-safety-advisor',
    prompt,
  };

  (globalThis as { __lastRovoOpenPayload?: RovoOpenPayload }).__lastRovoOpenPayload = payload;

  if (isForgeIframe()) {
    try {
      const bridge = await import('@forge/bridge');
      const enabled =
        typeof bridge?.rovo?.isEnabled === 'function'
          ? await bridge.rovo.isEnabled()
          : false;
      if (enabled && typeof bridge?.rovo?.open === 'function') {
        await bridge.rovo.open(payload);
        return {
          opened: true,
          mode: 'FORGE_ROVO_CHAT_OPENED',
          issueKey: workOrder.issueKey,
          payload,
        };
      }
    } catch {
      // Gracefully fall back when Rovo Chat is unavailable or throws on this tenant
    }
    return {
      opened: false,
      mode: 'ROVO_UNAVAILABLE_FALLBACK',
      issueKey: workOrder.issueKey,
      payload,
    };
  }

  return {
    opened: true,
    mode: 'STANDALONE_ROVO_BRIDGE_VERIFIED',
    issueKey: workOrder.issueKey,
    payload,
  };
}
