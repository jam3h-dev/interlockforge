import api, { route, type APIResponse, type Route } from '@forge/api';
import Resolver from '@forge/resolver';
import {
  syncSopEnvelopeWithConfluenceAsUser,
  type ConfluenceSyncResult,
  type SopSyncOptions,
} from '../confluence/sopSync';
import {
  detectPromptInjection,
  extractPlainTextFromAdf,
} from '../engine/interlockEngine';
import {
  PermitIssuanceDeniedError,
  type PermitToWorkCertificate,
} from '../engine/permitGenerator';
import {
  buildPermitToWorkCertificateAdf,
  extractNonGuardJiraCommentText,
  mergeAndBoundUntrustedSegments,
} from '../jira/adfBuilder';
import {
  seedCrisisWorkOrders,
  type SeedCrisisParams,
} from '../jira/safeIssueSeeder';
import { createCalibrationRemediationTaskAction } from '../rovo/actions';
import {
  ensureTenantSchema,
  resolveInstallationKey,
  type TenantInstallationContext,
} from '../sql/migrationGuard';
import {
  applyRemediationAndIssuePtwInSql,
  applySafeRemediationInSql,
  applySopDriftInSql,
  bindWorkOrderInSql,
  createCustomEnvelopeInSql,
  getDashboardStateFromSql,
  seedPresetInSql,
  touchEnvelopeUpdatedAtInSql,
  updateEnvelopeConfluencePageIdInSql,
  type BindWorkOrderInput,
  type CreateCustomEnvelopeInput,
  type DashboardStateSnapshot,
} from '../sql/repository';
import {
  industryPresetIdSchema,
  isReservedSyntheticSeedKey,
  type IndustryPresetId,
  type SopEnvelope,
  type WorkOrderInterlock,
} from '../sql/rowMappers';
import {
  queryIssueOwnerContextFromTwg,
  type IssueOwnerContextResult,
} from '../twg/graphQuery';

export interface EnrichedResolverDashboardResponse
  extends DashboardStateSnapshot {
  syncStatus: ConfluenceSyncResult;
  ownerContext: IssueOwnerContextResult;
}

export interface PtwJiraWritebackClient {
  requestJira(
    url: Route,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

export interface PtwJiraWritebackClients {
  userJiraClient?: PtwJiraWritebackClient;
  appJiraClient?: PtwJiraWritebackClient;
}

export interface PtwJiraWritebackResult {
  attempted: boolean;
  commentPosted: boolean;
  labelsUpdated: boolean;
  usedAppFallback: boolean;
}

let defaultPtwJiraClientsOverride: PtwJiraWritebackClients | null = null;

export function setDefaultPtwJiraClientsForTests(
  clients: PtwJiraWritebackClients | null
): void {
  defaultPtwJiraClientsOverride = clients;
}

let defaultLiveIssueReadClientsOverride: PtwJiraWritebackClients | null = null;

export function setDefaultLiveIssueReadClientsForTests(
  clients: PtwJiraWritebackClients | null
): void {
  defaultLiveIssueReadClientsOverride = clients;
}

let defaultSopSyncOptionsOverride: SopSyncOptions | null = null;

export function setDefaultSopSyncOptionsForTests(
  options: SopSyncOptions | null
): void {
  defaultSopSyncOptionsOverride = options;
}

function normalizeConfluencePageIdPayload(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (/^\d{1,20}$/.test(trimmed)) {
      return trimmed;
    }
    throw new Error(
      'Invalid Confluence page ID: expected a 1 to 20 digit numeric page ID, or null/empty to unlink.'
    );
  }
  if (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw > 0 &&
    /^\d{1,20}$/.test(String(raw))
  ) {
    return String(raw);
  }
  throw new Error(
    'Invalid Confluence page ID: expected a 1 to 20 digit numeric page ID, or null/empty to unlink.'
  );
}

async function fetchLiveJiraIssueSafetySnapshot(
  issueKey: string,
  isVirtual?: boolean
): Promise<{ liveSummary: string; liveUntrustedNotes: string } | null> {
  const cleanKey = String(issueKey ?? '')
    .trim()
    .toUpperCase();
  if (
    isVirtual === true ||
    isReservedSyntheticSeedKey(cleanKey) ||
    !/^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(cleanKey)
  ) {
    return null;
  }

  const issueRoute = route`/rest/api/3/issue/${cleanKey}?fields=summary,description,comment`;
  const reqInit = {
    method: 'GET',
    headers: { Accept: 'application/json' },
  };

  try {
    let res: Pick<APIResponse, 'ok' | 'status' | 'json'> | null = null;
    try {
      const userClient: PtwJiraWritebackClient =
        defaultLiveIssueReadClientsOverride?.userJiraClient ?? api.asUser();
      res = await userClient.requestJira(issueRoute, reqInit);
    } catch {
      res = null;
    }

    if (!res || res.status === 401 || res.status === 403) {
      const appClient: PtwJiraWritebackClient =
        defaultLiveIssueReadClientsOverride?.appJiraClient ?? api.asApp();
      res = await appClient.requestJira(issueRoute, reqInit);
    }

    if (!res?.ok) {
      return null;
    }

    const body = (await res.json()) as Record<string, unknown> | null;
    const fields =
      body?.fields && typeof body.fields === 'object'
        ? (body.fields as Record<string, unknown>)
        : undefined;
    if (!fields) {
      return null;
    }

    const liveSummary =
      typeof fields.summary === 'string' ? fields.summary.trim() : '';
    const descText = extractPlainTextFromAdf(fields.description).trim();
    const liveUntrustedNotes = mergeAndBoundUntrustedSegments([
      descText,
      extractNonGuardJiraCommentText(fields.comment),
    ]);

    return {
      liveSummary,
      liveUntrustedNotes,
    };
  } catch {
    return null;
  }
}

export async function writeBackPtwCertificateToJira(
  params: {
    workOrder: WorkOrderInterlock;
    certificate: PermitToWorkCertificate;
    envelope: SopEnvelope | null;
  },
  clients?: PtwJiraWritebackClients
): Promise<PtwJiraWritebackResult> {
  const { workOrder, certificate, envelope } = params;
  if (workOrder.isVirtual) {
    return {
      attempted: false,
      commentPosted: false,
      labelsUpdated: false,
      usedAppFallback: false,
    };
  }

  const activeClients = clients ?? defaultPtwJiraClientsOverride ?? {};
  const getUserClient = (): PtwJiraWritebackClient =>
    activeClients.userJiraClient ?? api.asUser();
  const getAppClient = (): PtwJiraWritebackClient =>
    activeClients.appJiraClient ?? api.asApp();

  let usedAppFallback = false;

  const invokeWithAppFallback = async (
    exec: (
      client: PtwJiraWritebackClient
    ) => Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>
  ): Promise<boolean> => {
    const firstRes = await exec(getUserClient());
    if (firstRes.ok) {
      return true;
    }
    if (firstRes.status === 401 || firstRes.status === 403) {
      usedAppFallback = true;
      const retryRes = await exec(getAppClient());
      return retryRes.ok;
    }
    return false;
  };

  const adfDocument = buildPermitToWorkCertificateAdf({
    issueKey: workOrder.issueKey,
    permitNumber: certificate.certId,
    certificateSha256: certificate.sha256,
    envelopeId: workOrder.envelopeId,
    sopTitle: envelope?.title ?? workOrder.envelopeId,
    sopVersion: workOrder.boundSopVersion,
    requestedLoadMa: workOrder.plannedCurrentMa,
    maxCurrentMa: envelope?.maxCurrentMa ?? workOrder.plannedCurrentMa,
    evaluatedAtUtc: certificate.issuedAtUtc,
  });

  let commentPosted = false;
  try {
    commentPosted = await invokeWithAppFallback((client) =>
      client.requestJira(
        route`/rest/api/3/issue/${workOrder.issueKey}/comment`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ body: adfDocument }),
        }
      )
    );
  } catch {
    commentPosted = false;
  }

  let labelsUpdated = false;
  try {
    labelsUpdated = await invokeWithAppFallback((client) =>
      client.requestJira(route`/rest/api/3/issue/${workOrder.issueKey}`, {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          update: {
            labels: [
              { remove: 'interlock-tripped' },
              { add: 'ptw-authorized' },
            ],
          },
        }),
      })
    );
  } catch {
    labelsUpdated = false;
  }

  return {
    attempted: true,
    commentPosted,
    labelsUpdated,
    usedAppFallback,
  };
}

function parsePresetIdOrDefault(
  raw: unknown,
  fallback: IndustryPresetId = 'SUBSTATION_22KV'
): IndustryPresetId {
  const parsed = industryPresetIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : fallback;
}

interface CallerHostIssueContext {
  issueKey: string | null;
  issueId: string | null;
}

function extractHostIssueFromCaller(
  payload?: Record<string, unknown>,
  context?: TenantInstallationContext
): CallerHostIssueContext {
  const payloadKey =
    typeof payload?.issueKey === 'string' && payload.issueKey.trim().length > 0
      ? payload.issueKey.trim().toUpperCase()
      : null;
  const extIssue = (context as Record<string, any> | undefined)?.extension
    ?.issue as Record<string, unknown> | undefined;
  const extKey =
    typeof extIssue?.key === 'string' && extIssue.key.trim().length > 0
      ? extIssue.key.trim().toUpperCase()
      : null;

  const rawExtId = extIssue?.id;
  const rawIssueId =
    typeof rawExtId === 'string' && rawExtId.trim().length > 0
      ? rawExtId.trim()
      : typeof rawExtId === 'number' && Number.isFinite(rawExtId)
        ? String(Math.trunc(rawExtId))
        : null;

  const issueKey = extKey ?? payloadKey;
  const issueId =
    rawIssueId && (Boolean(extKey) || !payloadKey) ? rawIssueId : null;

  return {
    issueKey,
    issueId,
  };
}

async function enrichDashboardWithSyncAndGraph(
  dashboard: DashboardStateSnapshot,
  context?: TenantInstallationContext,
  hostIssue?: CallerHostIssueContext
): Promise<EnrichedResolverDashboardResponse> {
  if (!dashboard.envelope) {
    return {
      ...dashboard,
      syncStatus: {
        synced: false,
        mode: 'NATIVE_FORGE_SQL_REGISTRY',
        pageId: null,
        pageTitle: null,
        pageVersion: null,
        detectedMaxCurrentMa: null,
        statusCode: null,
        reason: 'NO_ACTIVE_ENVELOPE',
      },
      ownerContext: {
        issueKey: 'UNBOUND',
        ownerTeamAri: 'ari:cloud:identity::team/ot-safety',
        linkedIssueKeys: [],
        source: 'FORGE_SQL_FALLBACK',
        fallbackReason: 'NO_ACTIVE_ENVELOPE',
      },
    };
  }

  const directCloudId =
    typeof context?.cloudId === 'string' && context.cloudId.trim().length > 0
      ? context.cloudId.trim()
      : null;
  const installContextSiteMatch =
    !directCloudId && typeof context?.installContext === 'string'
      ? context.installContext.trim().match(/ari:cloud:jira::site\/([^/]+)/i)
      : null;
  const cloudId =
    directCloudId ??
    (installContextSiteMatch?.[1]?.trim()
      ? installContextSiteMatch[1].trim()
      : null);

  const directAccountId =
    typeof context?.accountId === 'string' &&
    context.accountId.trim().length > 0
      ? context.accountId.trim()
      : null;
  const principalAccountRaw = (context as Record<string, any> | undefined)
    ?.principal?.accountId;
  const accountId =
    directAccountId ??
    (typeof principalAccountRaw === 'string' &&
    principalAccountRaw.trim().length > 0
      ? principalAccountRaw.trim()
      : null);

  const syncStatus = await syncSopEnvelopeWithConfluenceAsUser(
    dashboard.envelope,
    defaultSopSyncOptionsOverride ?? undefined
  );

  if (
    syncStatus.synced &&
    syncStatus.detectedMaxCurrentMa !== null &&
    syncStatus.detectedMaxCurrentMa > 0 &&
    dashboard.envelope &&
    syncStatus.detectedMaxCurrentMa !== dashboard.envelope.maxCurrentMa
  ) {
    dashboard = await applySopDriftInSql(context, {
      envelopeId: dashboard.envelope.envelopeId,
      newMaxCurrentMa: syncStatus.detectedMaxCurrentMa,
      changeReason: `Confluence SOP page ${syncStatus.pageId ?? ''} v${syncStatus.pageVersion ?? ''} synced`,
      changedBy: 'confluence-live-sync',
      sourceMode: 'CONFLUENCE_POLL_SYNC',
    });
  }

  const activeEnvelope = dashboard.envelope!;

  const hasNonSyntheticHostIssue =
    Boolean(hostIssue?.issueKey) &&
    !isReservedSyntheticSeedKey(hostIssue?.issueKey);

  const boundHostWo = hasNonSyntheticHostIssue
    ? dashboard.workOrders.find(
        (wo) =>
          wo.issueKey.toUpperCase() === hostIssue!.issueKey!.toUpperCase()
      )
    : undefined;

  const primaryWo =
    dashboard.workOrders.find((wo) => !wo.isVirtual) ?? dashboard.workOrders[0];

  const twgIssueKey = hasNonSyntheticHostIssue
    ? hostIssue!.issueKey!
    : primaryWo?.issueKey ?? activeEnvelope.envelopeId;

  const twgIssueAri =
    hasNonSyntheticHostIssue &&
    cloudId &&
    hostIssue?.issueId &&
    /^\d+$/.test(hostIssue.issueId)
      ? `ari:cloud:jira:${cloudId}:issue/${hostIssue.issueId}`
      : undefined;

  const twgIsVirtualIssue = hasNonSyntheticHostIssue
    ? boundHostWo
      ? boundHostWo.isVirtual
      : false
    : primaryWo?.isVirtual ?? true;

  const ownerContext = await queryIssueOwnerContextFromTwg(
    {
      issueKey: twgIssueKey,
      issueAri: twgIssueAri,
      cloudId,
      accountId,
      fallbackOwnerTeamAri: activeEnvelope.ownerTeamAri,
      fallbackLinkedIssueKeys: dashboard.workOrders.map((w) => w.issueKey),
    },
    {
      isVirtualIssue: twgIsVirtualIssue,
    }
  );

  return {
    ...dashboard,
    syncStatus,
    ownerContext,
  };
}

export const resolverDefinitionsMap = {
  warmupSchema: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    await ensureTenantSchema(context);
    return {
      ok: true,
      mode: 'FORGE_SQL_TIDB',
      installationKey: resolveInstallationKey(context),
      requestedSource:
        typeof payload?.source === 'string' ? payload.source : 'cockpit-mount',
    };
  },

  getDashboardState: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const presetId = payload?.presetId
      ? parsePresetIdOrDefault(payload.presetId)
      : undefined;
    const envelopeId =
      typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
        ? payload.envelopeId.trim()
        : undefined;
    const hostIssue = extractHostIssueFromCaller(payload, context);

    const snapshot = await getDashboardStateFromSql(context, {
      presetId,
      envelopeId,
      issueKey: hostIssue.issueKey ?? undefined,
    });
    return enrichDashboardWithSyncAndGraph(snapshot, context, hostIssue);
  },

  seedCrisis: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const params: SeedCrisisParams = {
      presetId: parsePresetIdOrDefault(payload?.presetId, 'SUBSTATION_22KV'),
      projectKey:
        typeof payload?.projectKey === 'string' ? payload.projectKey : null,
      baseTimeUtc:
        typeof payload?.baseTimeUtc === 'number' &&
        Number.isFinite(payload.baseTimeUtc)
          ? payload.baseTimeUtc
          : undefined,
    };
    const seedResult = await seedCrisisWorkOrders(params, context);
    const enriched = await enrichDashboardWithSyncAndGraph(
      seedResult.dashboard,
      context,
      hostIssue
    );
    return {
      ...enriched,
      seedMeta: {
        mode: seedResult.mode,
        fallbackReason: seedResult.fallbackReason,
        projectKey: seedResult.projectKey,
        selectedIssueTypeId: seedResult.selectedIssueTypeId,
        seededIssueKeys: seedResult.seededIssueKeys,
      },
    };
  },

  simulateSopDrift: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const rawLimitMa = payload?.nextMaxCurrentMa ?? payload?.newMaxCurrentMa;
    const newMaxCurrentMa =
      rawLimitMa !== undefined &&
      rawLimitMa !== null &&
      Number.isFinite(Number(rawLimitMa))
        ? Number(rawLimitMa)
        : undefined;
    const newMaxCurrentA =
      payload?.newMaxCurrentA !== undefined &&
      payload?.newMaxCurrentA !== null &&
      Number.isFinite(Number(payload.newMaxCurrentA))
        ? Number(payload.newMaxCurrentA)
        : undefined;

    const snapshot = await applySopDriftInSql(context, {
      envelopeId:
        typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
          ? payload.envelopeId.trim()
          : undefined,
      newMaxCurrentMa,
      newMaxCurrentA,
      changeReason:
        typeof payload?.changeReason === 'string'
          ? payload.changeReason
          : undefined,
      changedBy:
        typeof payload?.changedBy === 'string' ? payload.changedBy : undefined,
    });
    return enrichDashboardWithSyncAndGraph(snapshot, context, hostIssue);
  },

  switchPreset: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const presetId = parsePresetIdOrDefault(
      payload?.presetId,
      'SUBSTATION_22KV'
    );
    let snapshot = await getDashboardStateFromSql(context, { presetId });
    if (
      !snapshot.envelope ||
      snapshot.envelope.industryPreset !== presetId
    ) {
      snapshot = await seedPresetInSql(context, presetId);
    } else {
      await touchEnvelopeUpdatedAtInSql(context, snapshot.envelope.envelopeId);
      snapshot = await getDashboardStateFromSql(context, {
        envelopeId: snapshot.envelope.envelopeId,
      });
    }
    return enrichDashboardWithSyncAndGraph(snapshot, context, hostIssue);
  },

  bindConfluencePage: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const envelopeId =
      typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
        ? payload.envelopeId.trim()
        : undefined;
    const confluencePageId = normalizeConfluencePageIdPayload(
      payload?.confluencePageId
    );
    const updatedEnvelope = await updateEnvelopeConfluencePageIdInSql(context, {
      envelopeId,
      confluencePageId,
    });
    const snapshot = await getDashboardStateFromSql(context, {
      envelopeId: updatedEnvelope.envelopeId,
    });
    return enrichDashboardWithSyncAndGraph(snapshot, context, hostIssue);
  },

  createCustomEnvelope: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const formInput: CreateCustomEnvelopeInput = {
      envelopeId:
        typeof payload?.envelopeId === 'string'
          ? payload.envelopeId
          : undefined,
      siteCode: String(payload?.siteCode ?? 'BAY-CUSTOM-09'),
      title: String(payload?.title ?? 'Custom Operating Envelope'),
      maxCurrentMa:
        payload?.maxCurrentMa !== undefined
          ? Number(payload.maxCurrentMa)
          : undefined,
      maxCurrentA:
        payload?.maxCurrentA !== undefined
          ? Number(payload.maxCurrentA)
          : undefined,
      minVoltageMv:
        payload?.minVoltageMv !== undefined
          ? Number(payload.minVoltageMv)
          : undefined,
      minVoltageKv:
        payload?.minVoltageKv !== undefined
          ? Number(payload.minVoltageKv)
          : undefined,
      maxVoltageMv:
        payload?.maxVoltageMv !== undefined
          ? Number(payload.maxVoltageMv)
          : undefined,
      maxVoltageKv:
        payload?.maxVoltageKv !== undefined
          ? Number(payload.maxVoltageKv)
          : undefined,
      minTempCentiC:
        payload?.minTempCentiC !== undefined
          ? Number(payload.minTempCentiC)
          : undefined,
      minTempC:
        payload?.minTempC !== undefined ? Number(payload.minTempC) : undefined,
      maxTempCentiC:
        payload?.maxTempCentiC !== undefined
          ? Number(payload.maxTempCentiC)
          : undefined,
      maxTempC:
        payload?.maxTempC !== undefined ? Number(payload.maxTempC) : undefined,
      sensorTolerancePct:
        payload?.sensorTolerancePct !== undefined
          ? Number(payload.sensorTolerancePct)
          : undefined,
      cooldownMs:
        payload?.cooldownMs !== undefined
          ? Number(payload.cooldownMs)
          : undefined,
      cooldownMinutes:
        payload?.cooldownMinutes !== undefined
          ? Number(payload.cooldownMinutes)
          : undefined,
      requiredIsolations: Array.isArray(payload?.requiredIsolations)
        ? payload.requiredIsolations.map((x) => String(x))
        : undefined,
      requiredIsolationsCsv:
        typeof payload?.requiredIsolationsCsv === 'string'
          ? payload.requiredIsolationsCsv
          : undefined,
      confluencePageId:
        typeof payload?.confluencePageId === 'string'
          ? payload.confluencePageId
          : null,
    };

    const snapshot = await createCustomEnvelopeInSql(context, formInput);
    return enrichDashboardWithSyncAndGraph(snapshot, context, hostIssue);
  },

  bindWorkOrder: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const parseOptNum = (v: unknown): number | undefined =>
      v !== undefined && v !== null && String(v).trim() !== ''
        ? Number(v)
        : undefined;

    const targetIssueKey =
      payload?.issueKey !== undefined
        ? String(payload.issueKey)
        : hostIssue.issueKey ?? '';

    const bindInput: BindWorkOrderInput = {
      issueKey: targetIssueKey,
      envelopeId:
        typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
          ? payload.envelopeId.trim()
          : undefined,
      summary:
        typeof payload?.summary === 'string' ? payload.summary : undefined,
      boundSopVersion: parseOptNum(payload?.boundSopVersion),
      plannedCurrentMa: parseOptNum(payload?.plannedCurrentMa),
      plannedCurrentA: parseOptNum(payload?.plannedCurrentA),
      plannedVoltageMv: parseOptNum(payload?.plannedVoltageMv),
      plannedVoltageKv: parseOptNum(payload?.plannedVoltageKv),
      plannedTempCentiC: parseOptNum(payload?.plannedTempCentiC),
      plannedTempC: parseOptNum(payload?.plannedTempC),
      windowStartUtc: parseOptNum(payload?.windowStartUtc),
      windowEndUtc: parseOptNum(payload?.windowEndUtc),
      holdsLotoLock:
        typeof payload?.holdsLotoLock === 'boolean'
          ? payload.holdsLotoLock
          : undefined,
      isVirtual:
        typeof payload?.isVirtual === 'boolean' ? payload.isVirtual : undefined,
      untrustedNotes:
        typeof payload?.untrustedNotes === 'string'
          ? payload.untrustedNotes
          : undefined,
    };

    const explicitClearUntrustedNotes =
      (payload as Record<string, unknown> | undefined)?.clearUntrustedNotes ===
      true;
    let liveSnapClearedNotes = false;

    if (bindInput.isVirtual !== true) {
      const liveSnap = await fetchLiveJiraIssueSafetySnapshot(
        bindInput.issueKey,
        bindInput.isVirtual
      );
      if (
        liveSnap?.liveSummary &&
        (!bindInput.summary ||
          !bindInput.summary.trim() ||
          bindInput.summary
            .trim()
            .startsWith('Field Switching & Safety Interlock Verification ('))
      ) {
        bindInput.summary = liveSnap.liveSummary;
      }

      const extraSummaryInjection =
        liveSnap?.liveSummary &&
        bindInput.summary !== liveSnap.liveSummary &&
        detectPromptInjection(liveSnap.liveSummary, '').detected
          ? liveSnap.liveSummary
          : '';

      const mergedLiveNotes = mergeAndBoundUntrustedSegments([
        bindInput.untrustedNotes,
        liveSnap?.liveUntrustedNotes,
        extraSummaryInjection,
      ]);
      bindInput.untrustedNotes =
        mergedLiveNotes.length > 0 ? mergedLiveNotes : undefined;
      if (
        liveSnap !== null &&
        liveSnap.liveUntrustedNotes.trim().length === 0 &&
        mergedLiveNotes.length === 0
      ) {
        liveSnapClearedNotes = true;
      }
    } else if (
      typeof bindInput.untrustedNotes === 'string' &&
      bindInput.untrustedNotes.trim().length === 0
    ) {
      bindInput.untrustedNotes = undefined;
    }

    if (
      (explicitClearUntrustedNotes || liveSnapClearedNotes) &&
      bindInput.untrustedNotes === undefined
    ) {
      bindInput.clearUntrustedNotes = true;
    }

    const result = await bindWorkOrderInSql(context, bindInput);
    const enriched = await enrichDashboardWithSyncAndGraph(
      result.dashboard,
      context,
      hostIssue
    );
    return {
      ...enriched,
      boundWorkOrder: result.workOrder,
      boundEvaluation: result.evaluation,
    };
  },

  applySafeRemediation: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const targetIssueKey =
      payload?.issueKey !== undefined
        ? String(payload.issueKey)
        : hostIssue.issueKey ?? '';

    const result = await applySafeRemediationInSql(context, {
      issueKey: targetIssueKey,
      envelopeId:
        typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
          ? payload.envelopeId.trim()
          : undefined,
      appliedBy:
        typeof payload?.appliedBy === 'string' ? payload.appliedBy : undefined,
    });

    const enriched = await enrichDashboardWithSyncAndGraph(
      result.dashboard,
      context,
      hostIssue
    );
    return {
      ...enriched,
      state: enriched,
      workOrder: result.workOrder,
      evaluation: result.evaluation,
      remediationPlan: result.remediationPlan,
    };
  },

  applyRemediationAndIssuePtw: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const rawIssueKey = String(
      payload?.issueKey !== undefined
        ? payload.issueKey
        : hostIssue.issueKey ?? ''
    )
      .trim()
      .toUpperCase();
    const envelopeId =
      typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
        ? payload.envelopeId.trim()
        : undefined;

    const liveSnap = await fetchLiveJiraIssueSafetySnapshot(rawIssueKey);
    if (liveSnap) {
      const liveInjection = detectPromptInjection(
        liveSnap.liveSummary,
        liveSnap.liveUntrustedNotes
      );
      if (liveInjection.detected) {
        const persistedNotes = mergeAndBoundUntrustedSegments([
          liveSnap.liveUntrustedNotes,
          detectPromptInjection(liveSnap.liveSummary, '').detected
            ? liveSnap.liveSummary
            : '',
        ]);
        await bindWorkOrderInSql(context, {
          issueKey: rawIssueKey,
          envelopeId,
          untrustedNotes: persistedNotes,
        });
        throw new PermitIssuanceDeniedError(
          `Permit-to-Work denied for ${rawIssueKey}: untrusted override directive detected in live Jira issue (${liveInjection.auditNote ?? 'PROMPT_INJECTION_BLOCKED'}). Sanitize adversarial override text before sealing a legal PTW certificate.`
        );
      }
    }

    const result = await applyRemediationAndIssuePtwInSql(context, {
      issueKey: rawIssueKey,
      envelopeId,
      issuedBy:
        typeof payload?.issuedBy === 'string' ? payload.issuedBy : undefined,
    });

    const jiraWriteback = await writeBackPtwCertificateToJira({
      workOrder: result.workOrder,
      certificate: result.certificate,
      envelope: result.dashboard.envelope,
    });

    const enriched = await enrichDashboardWithSyncAndGraph(
      result.dashboard,
      context,
      hostIssue
    );
    return {
      ...enriched,
      state: enriched,
      workOrder: result.workOrder,
      evaluation: result.evaluation,
      remediationPlan: result.remediationPlan,
      certificate: result.certificate,
      jiraWriteback,
    };
  },

  createCalibrationRemediationTask: async ({
    payload,
    context,
  }: {
    payload?: Record<string, unknown>;
    context?: TenantInstallationContext;
  }) => {
    const actionResult = await createCalibrationRemediationTaskAction(
      payload,
      context
    );

    const presetId = payload?.presetId
      ? parsePresetIdOrDefault(payload.presetId)
      : undefined;
    const envelopeId =
      typeof payload?.envelopeId === 'string' && payload.envelopeId.trim()
        ? payload.envelopeId.trim()
        : undefined;
    const hostIssue = extractHostIssueFromCaller(payload, context);
    const targetIssueKey =
      actionResult.blockedIssueKey &&
      actionResult.blockedIssueKey !== 'UNSPECIFIED'
        ? actionResult.blockedIssueKey
        : hostIssue.issueKey ?? undefined;

    const snapshot = await getDashboardStateFromSql(context, {
      presetId,
      envelopeId,
      issueKey: targetIssueKey,
    });
    const enrichedDashboard = await enrichDashboardWithSyncAndGraph(
      snapshot,
      context,
      hostIssue
    );

    return {
      ...actionResult,
      state: enrichedDashboard,
    };
  },
} as const;

export function createInterlockResolver(): Resolver {
  const ResolverCtor =
    typeof Resolver === 'function'
      ? Resolver
      : (Resolver as unknown as { default: typeof Resolver }).default;
  const resolver = new ResolverCtor();

  resolver.define('warmupSchema', async ({ payload, context }) =>
    resolverDefinitionsMap.warmupSchema({ payload, context })
  );

  resolver.define('getDashboardState', async ({ payload, context }) =>
    resolverDefinitionsMap.getDashboardState({ payload, context })
  );

  resolver.define('seedCrisis', async ({ payload, context }) =>
    resolverDefinitionsMap.seedCrisis({ payload, context })
  );

  resolver.define('simulateSopDrift', async ({ payload, context }) =>
    resolverDefinitionsMap.simulateSopDrift({ payload, context })
  );

  resolver.define('switchPreset', async ({ payload, context }) =>
    resolverDefinitionsMap.switchPreset({ payload, context })
  );

  resolver.define('bindConfluencePage', async ({ payload, context }) =>
    resolverDefinitionsMap.bindConfluencePage({ payload, context })
  );

  resolver.define('createCustomEnvelope', async ({ payload, context }) =>
    resolverDefinitionsMap.createCustomEnvelope({ payload, context })
  );

  resolver.define('bindWorkOrder', async ({ payload, context }) =>
    resolverDefinitionsMap.bindWorkOrder({ payload, context })
  );

  resolver.define('applySafeRemediation', async ({ payload, context }) =>
    resolverDefinitionsMap.applySafeRemediation({ payload, context })
  );

  resolver.define(
    'applyRemediationAndIssuePtw',
    async ({ payload, context }) =>
      resolverDefinitionsMap.applyRemediationAndIssuePtw({ payload, context })
  );

  resolver.define(
    'createCalibrationRemediationTask',
    async ({ payload, context }) =>
      resolverDefinitionsMap.createCalibrationRemediationTask({
        payload,
        context,
      })
  );

  return resolver;
}

const resolverInstance = createInterlockResolver();

export const resolverHandler = resolverInstance.getDefinitions();
