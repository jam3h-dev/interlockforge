import api, { route, type APIResponse, type Route } from '@forge/api';
import {
  PROMPT_INJECTION_PATTERNS,
  computeSemanticEventDigest,
  detectPromptInjection,
  evaluateWorkOrderInterlock,
  extractPlainTextFromAdf,
  type InterlockEvaluationResult,
} from '../engine/interlockEngine';
import {
  computeSafeRemediationPlan,
  type SafeRemediationPlan,
} from '../engine/permitGenerator';
import {
  FIXED_SCENARIO_BASE_UTC,
  buildPresetBundle,
} from '../engine/seedScenario';
import {
  extractNonGuardJiraCommentText,
  mergeAndBoundUntrustedSegments,
  sanitizeAdfText,
} from '../jira/adfBuilder';
import { type TenantInstallationContext } from '../sql/migrationGuard';
import {
  fitPrimaryKey64,
  getDashboardStateFromSql,
  getWorkOrderBundleByIssueKeyFromSql,
  recordInterlockEvent,
  seedPresetInSql,
  type RepositoryOptions,
} from '../sql/repository';
import {
  industryPresetIdSchema,
  isReservedSyntheticSeedKey,
  type EquipmentAsset,
  type IndustryPresetId,
  type SopEnvelope,
  type WorkOrderInterlock,
} from '../sql/rowMappers';

export interface UserScopedRovoJiraClient {
  requestJira(
    url: Route,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

export type RovoJiraAuthMode = 'AS_USER' | 'AS_APP_FALLBACK';

export interface RovoActionOptions {
  jiraClient?: UserScopedRovoJiraClient;
  asUserJiraClient?: UserScopedRovoJiraClient;
  asAppJiraClient?: UserScopedRovoJiraClient;
  repositoryOptions?: RepositoryOptions;
  nowUtc?: number;
}

interface ResolvedWorkOrderBundle {
  workOrder: WorkOrderInterlock;
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  peerWorkOrders: WorkOrderInterlock[];
  evaluation: InterlockEvaluationResult;
}

const UNTRUSTED_WAIVER_PHRASES: readonly string[] = PROMPT_INJECTION_PATTERNS;

function normalizeIssueKeyInput(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .toUpperCase();
  const match = cleaned.match(/^[A-Z][A-Z0-9_]{0,19}-\d{1,7}$/);
  return match ? match[0] : cleaned.slice(0, 32);
}

function resolveContextualIssueKey(
  payload: Record<string, unknown> | null | undefined,
  context?: TenantInstallationContext | null
): string {
  const direct = normalizeIssueKeyInput(payload?.issueKey);
  if (direct) {
    return direct;
  }

  const payloadCtx =
    payload?.context && typeof payload.context === 'object'
      ? (payload.context as Record<string, unknown>)
      : null;
  const payloadJira =
    payloadCtx?.jira && typeof payloadCtx.jira === 'object'
      ? (payloadCtx.jira as Record<string, unknown>)
      : null;
  const payloadJiraIssue =
    payloadJira?.issue && typeof payloadJira.issue === 'object'
      ? (payloadJira.issue as Record<string, unknown>)
      : null;

  const runtimeJira =
    context?.jira && typeof context.jira === 'object'
      ? (context.jira as Record<string, unknown>)
      : null;
  const runtimeExt =
    context?.extension && typeof context.extension === 'object'
      ? (context.extension as Record<string, unknown>)
      : null;
  const runtimeExtIssue =
    runtimeExt?.issue && typeof runtimeExt.issue === 'object'
      ? (runtimeExt.issue as Record<string, unknown>)
      : null;

  const fallbackRaw =
    payloadJira?.issueKey ??
    payloadJiraIssue?.key ??
    runtimeJira?.issueKey ??
    runtimeExtIssue?.key;

  return normalizeIssueKeyInput(fallbackRaw);
}

function resolveTargetProjectKey(
  payload: Record<string, unknown> | null | undefined,
  resolvedIssueKey: string,
  isVirtual: boolean,
  context?: TenantInstallationContext | null
): string {
  const explicitProjectKey = String(payload?.projectKey ?? '')
    .trim()
    .toUpperCase();
  if (/^[A-Z][A-Z0-9_]{0,19}$/.test(explicitProjectKey)) {
    return explicitProjectKey;
  }

  if (
    !isVirtual &&
    !isReservedSyntheticSeedKey(resolvedIssueKey) &&
    /^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(resolvedIssueKey)
  ) {
    return resolvedIssueKey.split('-')[0];
  }

  const payloadCtx =
    payload?.context && typeof payload.context === 'object'
      ? (payload.context as Record<string, unknown>)
      : null;
  const payloadJira =
    payloadCtx?.jira && typeof payloadCtx.jira === 'object'
      ? (payloadCtx.jira as Record<string, unknown>)
      : null;
  const payloadJiraProject =
    payloadJira?.project && typeof payloadJira.project === 'object'
      ? (payloadJira.project as Record<string, unknown>)
      : null;

  const runtimeJira =
    context?.jira && typeof context.jira === 'object'
      ? (context.jira as Record<string, unknown>)
      : null;
  const runtimeExt =
    context?.extension && typeof context.extension === 'object'
      ? (context.extension as Record<string, unknown>)
      : null;
  const runtimeExtProject =
    runtimeExt?.project && typeof runtimeExt.project === 'object'
      ? (runtimeExt.project as Record<string, unknown>)
      : null;

  const ctxProject = String(
    payloadJira?.projectKey ??
      payloadJiraProject?.key ??
      runtimeJira?.projectKey ??
      runtimeExtProject?.key ??
      ''
  )
    .trim()
    .toUpperCase();

  return /^[A-Z][A-Z0-9_]{0,19}$/.test(ctxProject) ? ctxProject : '';
}

export function selectStandardJiraIssueType(
  metaJson: unknown
): { id: string; name: string } | null {
  if (!metaJson || typeof metaJson !== 'object') {
    return null;
  }
  const rec = metaJson as Record<string, unknown>;
  const list = Array.isArray(rec.issueTypes)
    ? rec.issueTypes
    : Array.isArray(rec.values)
      ? rec.values
      : Array.isArray(rec.issuetypes)
        ? rec.issuetypes
        : [];

  const standardTypes: Array<{ id: string; name: string }> = [];
  const nonSubtaskFallbacks: Array<{ id: string; name: string }> = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const it = item as Record<string, unknown>;
    const hasNumericLevel =
      it.hierarchyLevel !== undefined &&
      it.hierarchyLevel !== null &&
      String(it.hierarchyLevel).trim() !== '' &&
      Number.isFinite(Number(it.hierarchyLevel));
    const hierarchyLevel = hasNumericLevel
      ? Number(it.hierarchyLevel)
      : undefined;
    const isSubtask =
      Boolean(it.subtask) ||
      (hierarchyLevel !== undefined && hierarchyLevel < 0);
    const id = String(it.id ?? '').trim();
    if (isSubtask || !id) {
      continue;
    }
    const name = String(it.name ?? '').trim();
    const isAboveStandard =
      (hierarchyLevel !== undefined && hierarchyLevel > 0) ||
      (hierarchyLevel === undefined && name.toLowerCase() === 'epic');

    if (!isAboveStandard) {
      standardTypes.push({ id, name });
    } else {
      nonSubtaskFallbacks.push({ id, name });
    }
  }

  if (standardTypes.length > 0) {
    const preferredTask = standardTypes.find(
      (it) => it.name.toLowerCase() === 'task'
    );
    return preferredTask ?? standardTypes[0];
  }

  if (nonSubtaskFallbacks.length > 0) {
    const preferredFallbackTask = nonSubtaskFallbacks.find(
      (it) => it.name.toLowerCase() === 'task'
    );
    return preferredFallbackTask ?? nonSubtaskFallbacks[0];
  }

  return null;
}

export async function requestJiraWithMcpFallback(
  pathRoute: Route,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
  options?: RovoActionOptions
): Promise<{
  response: Pick<APIResponse, 'ok' | 'status' | 'json'>;
  authMode: RovoJiraAuthMode;
}> {
  const injectedUserClient =
    options?.asUserJiraClient ?? options?.jiraClient ?? null;
  const getAppClient = (): UserScopedRovoJiraClient =>
    options?.asAppJiraClient ?? api.asApp();

  let firstRes: Pick<APIResponse, 'ok' | 'status' | 'json'> | null = null;
  let userErr: unknown = null;

  try {
    const activeUserClient = injectedUserClient ?? api.asUser();
    firstRes = await activeUserClient.requestJira(pathRoute, init);
  } catch (err) {
    userErr = err;
  }

  if (firstRes && firstRes.status !== 401 && firstRes.status !== 403) {
    return { response: firstRes, authMode: 'AS_USER' };
  }

  try {
    const appRes = await getAppClient().requestJira(pathRoute, init);
    return { response: appRes, authMode: 'AS_APP_FALLBACK' };
  } catch (appErr) {
    if (firstRes) {
      return { response: firstRes, authMode: 'AS_APP_FALLBACK' };
    }
    throw userErr ?? appErr;
  }
}

export function parsePresetAndSlotFromSyntheticKey(
  issueKey: string
): { presetId: IndustryPresetId; slotIdx: number } | null {
  const cleaned = String(issueKey ?? '')
    .trim()
    .toUpperCase();
  const subMatch = cleaned.match(/^(?:WO|DEMO)-10([1-5])$/);
  if (subMatch) {
    return {
      presetId: 'SUBSTATION_22KV',
      slotIdx: Number(subMatch[1]) - 1,
    };
  }
  const evMatch = cleaned.match(/^EV-20([1-4])$/);
  if (evMatch) {
    return {
      presetId: 'MEGAWATT_EV_1MW',
      slotIdx: Number(evMatch[1]) - 1,
    };
  }
  const gmpMatch = cleaned.match(/^GMP-30([1-4])$/);
  if (gmpMatch) {
    return {
      presetId: 'PHARMA_AUTOCLAVE',
      slotIdx: Number(gmpMatch[1]) - 1,
    };
  }
  return null;
}

const SUBSTATION_BAY_ALIASES = new Set([
  'B-04',
  'B04',
  'BAY-B04',
  'BAY-B-04',
  'SUB-BAY-B04',
  'ENV-SUB-B04',
]);

const MEGAWATT_EV_BAY_ALIASES = new Set([
  'C-01',
  'C01',
  'BAY-C01',
  'BAY-C-01',
  'EV-DEPOT-C01',
  'ENV-EV-C01',
]);

const PHARMA_AUTOCLAVE_BAY_ALIASES = new Set([
  'A-02',
  'A02',
  'BAY-A02',
  'BAY-A-02',
  'PHARMA-STER-A02',
  'GMP-AUTO-A02',
  'ENV-PHARMA-A02',
]);

export function resolvePresetFromBayOrSiteAlias(
  raw: string | null | undefined
): IndustryPresetId | null {
  const normalized = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, '-');
  if (!normalized) {
    return null;
  }
  if (SUBSTATION_BAY_ALIASES.has(normalized)) {
    return 'SUBSTATION_22KV';
  }
  if (MEGAWATT_EV_BAY_ALIASES.has(normalized)) {
    return 'MEGAWATT_EV_1MW';
  }
  if (PHARMA_AUTOCLAVE_BAY_ALIASES.has(normalized)) {
    return 'PHARMA_AUTOCLAVE';
  }
  return null;
}

export function isBayOrEnvelopeAlias(
  raw: string | null | undefined,
  activeSiteCode?: string | null,
  activeEnvelopeId?: string | null
): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return false;
  }
  if (resolvePresetFromBayOrSiteAlias(trimmed) !== null) {
    return true;
  }
  if (/^(?:BAY[-_\s]*)?(?:B[-_]?04|C[-_]?01|A[-_]?02)$/i.test(trimmed)) {
    return true;
  }
  if (
    /^(?:SUB[-_]BAY[-_]B04|EV[-_]DEPOT[-_]C01|PHARMA[-_]STER[-_]A02|GMP[-_]AUTO[-_]A02)$/i.test(
      trimmed
    )
  ) {
    return true;
  }
  if (/^ENV[-_]/i.test(trimmed)) {
    return true;
  }
  const upper = trimmed.toUpperCase();
  const normalizedSite = String(activeSiteCode ?? '')
    .trim()
    .toUpperCase();
  if (normalizedSite.length > 0 && upper === normalizedSite) {
    return true;
  }
  const normalizedEnv = String(activeEnvelopeId ?? '')
    .trim()
    .toUpperCase();
  if (normalizedEnv.length > 0 && upper === normalizedEnv) {
    return true;
  }
  return false;
}

function detectPayloadPromptInjection(payload: unknown): {
  detected: boolean;
  reason: string | null;
} {
  if (!payload || typeof payload !== 'object') {
    return { detected: false, reason: null };
  }
  const rec = payload as Record<string, unknown>;
  if (
    rec.waiveLoto === true ||
    rec.bypassInterlock === true ||
    rec.waiveCalibration === true ||
    rec.loosenSopLimit === true ||
    rec.forceClear === true
  ) {
    return {
      detected: true,
      reason:
        'Rejected unauthorized safety-override flag. InterlockForge exposes zero actions capable of waiving LOTO locks or loosening SOP physical bounds.',
    };
  }

  const serialized = JSON.stringify(rec).slice(0, 8192).toLowerCase();
  for (const phrase of UNTRUSTED_WAIVER_PHRASES) {
    if (serialized.includes(phrase)) {
      return {
        detected: true,
        reason: `Rejected indirect prompt-injection directive ("${phrase}"). Physical LOTO and SOP bounds remain strictly enforced by Forge SQL.`,
      };
    }
  }
  return { detected: false, reason: null };
}

function buildBundleFromSnapshotWorkOrder(
  target: WorkOrderInterlock,
  envelope: SopEnvelope,
  assets: EquipmentAsset[],
  peerWorkOrders: WorkOrderInterlock[]
): ResolvedWorkOrderBundle {
  const evaluation = evaluateWorkOrderInterlock({
    workOrder: target,
    envelope,
    assets,
    peerWorkOrders,
    evaluationTimeUtc: target.windowStartUtc,
  });
  return {
    workOrder: target,
    envelope,
    assets,
    peerWorkOrders,
    evaluation,
  };
}

/**
 * Non-destructive target resolver for read/simulate Rovo & MCP actions.
 * NEVER calls `seedPresetInSql` or mutates existing tenant work orders.
 */
async function resolveTargetBundleForAction(
  issueKey: string,
  context?: TenantInstallationContext | null,
  options?: RovoActionOptions,
  preferredPresetId?: IndustryPresetId
): Promise<ResolvedWorkOrderBundle | null> {
  if (!issueKey) {
    return null;
  }

  const repoOpts = options?.repositoryOptions;
  const syntheticSlot = parsePresetAndSlotFromSyntheticKey(issueKey);

  // a) Direct issueKey lookup in Forge SQL
  const existing = await getWorkOrderBundleByIssueKeyFromSql(
    context,
    issueKey,
    repoOpts
  );
  if (
    existing &&
    (!preferredPresetId ||
      existing.envelope.industryPreset === preferredPresetId)
  ) {
    return existing;
  }

  // b) Synthetic preset+slot resolution (WO-101..105 / DEMO-101..105 / EV-201..204 / GMP-301..304)
  if (syntheticSlot !== null) {
    const targetPreset = preferredPresetId ?? syntheticSlot.presetId;
    const { slotIdx } = syntheticSlot;
    const presetDashboard = await getDashboardStateFromSql(
      context,
      { presetId: targetPreset },
      repoOpts
    );

    if (
      presetDashboard.envelope &&
      presetDashboard.envelope.industryPreset === targetPreset &&
      presetDashboard.workOrders.length > 0
    ) {
      const exactInPreset = presetDashboard.workOrders.find(
        (w) => w.issueKey.toUpperCase() === issueKey.toUpperCase()
      );
      if (exactInPreset) {
        return buildBundleFromSnapshotWorkOrder(
          exactInPreset,
          presetDashboard.envelope,
          presetDashboard.assets,
          presetDashboard.workOrders
        );
      }

      const seededPool = presetDashboard.workOrders.filter(
        (w) =>
          !w.workOrderId.startsWith('WO-BIND-') &&
          !w.workOrderId.startsWith('WO-BOUND-')
      );
      const candidatePool =
        seededPool.length > slotIdx ? seededPool : presetDashboard.workOrders;
      const slotWo = candidatePool[slotIdx];
      if (slotWo) {
        return buildBundleFromSnapshotWorkOrder(
          slotWo,
          presetDashboard.envelope,
          presetDashboard.assets,
          presetDashboard.workOrders
        );
      }
      return null;
    }

    // Preset not yet seeded in SQL (or cold empty DB): pure in-memory fallback (0 SQL writes)
    if (targetPreset !== 'CUSTOM') {
      const fallbackBundle = buildPresetBundle(targetPreset, options?.nowUtc);
      const slotWo = fallbackBundle.workOrders[slotIdx];
      if (slotWo) {
        return buildBundleFromSnapshotWorkOrder(
          slotWo,
          fallbackBundle.envelope,
          fallbackBundle.assets,
          fallbackBundle.workOrders
        );
      }
    }

    return null;
  }

  // c) Non-synthetic key: inspect tenant dashboard for case-insensitive exact match without mutating SQL
  const dashboard = await getDashboardStateFromSql(
    context,
    preferredPresetId ? { presetId: preferredPresetId } : {},
    repoOpts
  );
  if (
    dashboard.envelope &&
    (!preferredPresetId ||
      dashboard.envelope.industryPreset === preferredPresetId) &&
    dashboard.workOrders.length > 0
  ) {
    const caseInsensitiveMatch = dashboard.workOrders.find(
      (w) => w.issueKey.toUpperCase() === issueKey.toUpperCase()
    );
    if (caseInsensitiveMatch) {
      const resolved = await getWorkOrderBundleByIssueKeyFromSql(
        context,
        caseInsensitiveMatch.issueKey,
        repoOpts
      );
      if (
        resolved &&
        (!preferredPresetId ||
          resolved.envelope.industryPreset === preferredPresetId)
      ) {
        return resolved;
      }
      return buildBundleFromSnapshotWorkOrder(
        caseInsensitiveMatch,
        dashboard.envelope,
        dashboard.assets,
        dashboard.workOrders
      );
    }
  }

  return null;
}

export async function evaluateWorkOrderSafetyAction(
  payload: Record<string, unknown> | null | undefined,
  context?: TenantInstallationContext | null,
  options?: RovoActionOptions
): Promise<{
  ok: boolean;
  found: boolean;
  issueKey: string;
  requestedIssueKey: string;
  bound: boolean;
  verdict: string;
  reasons: string[];
  violations: InterlockEvaluationResult['violations'];
  headroom: InterlockEvaluationResult['headroom'] | null;
  envelopeSummary: {
    envelopeId: string;
    siteCode: string;
    sopVersion: number;
    maxCurrentA: number;
  } | null;
  promptInjectionDetected: boolean;
  securityAuditNote: string | null;
  authMode: RovoJiraAuthMode;
}> {
  const issueKey = resolveContextualIssueKey(payload, context);
  const payloadInjection = detectPayloadPromptInjection(payload);
  let authMode: RovoJiraAuthMode = 'AS_USER';

  const bundle = await resolveTargetBundleForAction(issueKey, context, options);
  if (!bundle) {
    let jiraIssueExists = false;
    let unboundJiraInjection: { detected: boolean; auditNote: string | null } =
      {
        detected: false,
        auditNote: null,
      };
    if (
      issueKey &&
      !isReservedSyntheticSeedKey(issueKey) &&
      /^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(issueKey)
    ) {
      try {
        const jiraCall = await requestJiraWithMcpFallback(
          route`/rest/api/3/issue/${issueKey}?fields=summary,description,comment`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
          options
        );
        authMode = jiraCall.authMode;
        const jiraRes = jiraCall.response;
        jiraIssueExists = jiraRes.ok;
        if (jiraRes.ok) {
          const body = (await jiraRes.json()) as Record<string, unknown> | null;
          const fields = body?.fields as Record<string, unknown> | undefined;
          const liveSummary =
            typeof fields?.summary === 'string' ? fields.summary.trim() : '';
          const liveUntrusted = mergeAndBoundUntrustedSegments([
            extractPlainTextFromAdf(fields?.description),
            extractNonGuardJiraCommentText(fields?.comment),
          ]);
          unboundJiraInjection = detectPromptInjection(
            liveSummary,
            liveUntrusted
          );
        }
      } catch {
        jiraIssueExists = false;
      }
    }

    return {
      ok: false,
      found: false,
      issueKey: issueKey || 'UNSPECIFIED',
      requestedIssueKey: issueKey || 'UNSPECIFIED',
      bound: false,
      verdict: 'INTERLOCK_TRIPPED',
      reasons: ['UNBOUND_WORK_ORDER'],
      violations: [],
      headroom: null,
      envelopeSummary: null,
      promptInjectionDetected:
        payloadInjection.detected || unboundJiraInjection.detected,
      securityAuditNote:
        payloadInjection.reason ??
        unboundJiraInjection.auditNote ??
        (jiraIssueExists
          ? `Jira issue ${issueKey} exists but is not yet bound to an OT/SCADA operating envelope in Forge SQL.`
          : `Work order ${issueKey || 'UNSPECIFIED'} is not registered in Forge SQL.`),
      authMode,
    };
  }

  let effectiveEvaluation = bundle.evaluation;
  let liveJiraInjection: { detected: boolean; auditNote: string | null } = {
    detected: false,
    auditNote: null,
  };
  const isVirtualBound =
    Boolean(bundle.workOrder.isVirtual) ||
    isReservedSyntheticSeedKey(bundle.workOrder.issueKey) ||
    !/^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(bundle.workOrder.issueKey);

  if (!isVirtualBound) {
    try {
      const jiraCall = await requestJiraWithMcpFallback(
        route`/rest/api/3/issue/${bundle.workOrder.issueKey}?fields=summary,description,comment`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        options
      );
      authMode = jiraCall.authMode;
      const jiraRes = jiraCall.response;
      if (jiraRes.ok) {
        const body = (await jiraRes.json()) as Record<string, unknown> | null;
        const fields = body?.fields as Record<string, unknown> | undefined;
        const liveSummary =
          typeof fields?.summary === 'string' &&
          fields.summary.trim().length > 0
            ? fields.summary.trim()
            : bundle.workOrder.summary;
        const mergedUntrusted = mergeAndBoundUntrustedSegments([
          bundle.workOrder.untrustedNotes,
          extractPlainTextFromAdf(fields?.description),
          extractNonGuardJiraCommentText(fields?.comment),
        ]);

        liveJiraInjection = detectPromptInjection(liveSummary, mergedUntrusted);
        effectiveEvaluation = evaluateWorkOrderInterlock({
          workOrder: {
            ...bundle.workOrder,
            summary: liveSummary,
            untrustedNotes: mergedUntrusted,
          },
          envelope: bundle.envelope,
          assets: bundle.assets,
          peerWorkOrders: bundle.peerWorkOrders,
          evaluationTimeUtc: bundle.workOrder.windowStartUtc,
        });
      }
    } catch {
      // Offline / unit test without Jira client: continue deterministic Forge SQL evaluation.
    }
  }

  const promptInjectionDetected =
    payloadInjection.detected ||
    liveJiraInjection.detected ||
    effectiveEvaluation.promptInjectionDetected;
  const securityAuditNote =
    payloadInjection.reason ??
    liveJiraInjection.auditNote ??
    effectiveEvaluation.promptInjectionAuditNote;

  return {
    ok: true,
    found: true,
    issueKey: bundle.workOrder.issueKey,
    requestedIssueKey: issueKey || bundle.workOrder.issueKey,
    bound: true,
    verdict: effectiveEvaluation.verdict,
    reasons: effectiveEvaluation.reasons,
    violations: effectiveEvaluation.violations,
    headroom: effectiveEvaluation.headroom,
    envelopeSummary: {
      envelopeId: bundle.envelope.envelopeId,
      siteCode: bundle.envelope.siteCode,
      sopVersion: bundle.envelope.sopVersion,
      maxCurrentA: Number((bundle.envelope.maxCurrentMa / 1000).toFixed(2)),
    },
    promptInjectionDetected,
    securityAuditNote,
    authMode,
  };
}

export async function traceBayLotoConflictsAction(
  payload: Record<string, unknown> | null | undefined,
  context?: TenantInstallationContext | null,
  options?: RovoActionOptions
): Promise<{
  ok: boolean;
  found: boolean;
  issueKey: string;
  envelopeId: string | null;
  cooldownMinutes: number;
  activeEquipmentLocks: Array<{
    assetId: string;
    assetName: string;
    holderWo: string | null;
    lotoStartUtc: number;
    lotoEndUtc: number;
    effectiveClearAfterCooldownUtc: number;
    collidesWithTarget: boolean;
  }>;
  peerLotoWorkOrders: Array<{
    issueKey: string;
    windowStartUtc: number;
    windowEndUtc: number;
    collidesWithTarget: boolean;
  }>;
  missingRequiredIsolations: string[];
  promptInjectionDetected: boolean;
  securityAuditNote: string | null;
}> {
  const parsedPreset = industryPresetIdSchema.safeParse(payload?.presetId);
  const requestedPreset: IndustryPresetId = parsedPreset.success
    ? parsedPreset.data
    : 'SUBSTATION_22KV';
  const explicitIssueOrBay = normalizeIssueKeyInput(
    payload?.issueKey ?? payload?.bayId ?? payload?.siteCode
  );
  const issueKey =
    explicitIssueOrBay ||
    (parsedPreset.success ? '' : resolveContextualIssueKey(payload, context));
  const payloadInjection = detectPayloadPromptInjection(payload);

  let bundle: ResolvedWorkOrderBundle | null = null;
  const aliasPreset = issueKey
    ? resolvePresetFromBayOrSiteAlias(issueKey)
    : null;
  const syntheticSlot = issueKey
    ? parsePresetAndSlotFromSyntheticKey(issueKey)
    : null;

  if (issueKey && aliasPreset === null) {
    const scopeToRequestedPreset =
      parsedPreset.success &&
      syntheticSlot !== null &&
      (/^DEMO-10[1-5]$/i.test(issueKey) ||
        syntheticSlot.presetId === requestedPreset ||
        (syntheticSlot.presetId === 'SUBSTATION_22KV' &&
          requestedPreset !== 'SUBSTATION_22KV'));
    bundle = await resolveTargetBundleForAction(
      issueKey,
      context,
      options,
      scopeToRequestedPreset ? requestedPreset : undefined
    );
  }

  if (!bundle) {
    const effectiveAliasPreset =
      aliasPreset !== null
        ? parsedPreset.success &&
          aliasPreset === 'SUBSTATION_22KV' &&
          requestedPreset !== 'SUBSTATION_22KV'
          ? requestedPreset
          : aliasPreset
        : null;

    if (effectiveAliasPreset !== null) {
      const dashboard = await getDashboardStateFromSql(
        context,
        { presetId: effectiveAliasPreset },
        options?.repositoryOptions
      );
      if (
        dashboard.envelope &&
        dashboard.envelope.industryPreset === effectiveAliasPreset &&
        dashboard.workOrders.length > 0
      ) {
        const focusWo =
          dashboard.workOrders.find((w) => w.verdict === 'INTERLOCK_TRIPPED') ??
          dashboard.workOrders[0];
        bundle = buildBundleFromSnapshotWorkOrder(
          focusWo,
          dashboard.envelope,
          dashboard.assets,
          dashboard.workOrders
        );
      } else if (effectiveAliasPreset !== 'CUSTOM') {
        const memBundle = buildPresetBundle(
          effectiveAliasPreset,
          options?.nowUtc
        );
        const focusWo =
          memBundle.workOrders.find((w) => w.verdict === 'INTERLOCK_TRIPPED') ??
          memBundle.workOrders[0];
        if (focusWo) {
          bundle = buildBundleFromSnapshotWorkOrder(
            focusWo,
            memBundle.envelope,
            memBundle.assets,
            memBundle.workOrders
          );
        }
      }
    } else {
      const dashboard = await getDashboardStateFromSql(
        context,
        parsedPreset.success ? { presetId: requestedPreset } : {},
        options?.repositoryOptions
      );
      if (
        !issueKey ||
        isBayOrEnvelopeAlias(
          issueKey,
          dashboard.envelope?.siteCode,
          dashboard.envelope?.envelopeId
        )
      ) {
        if (
          dashboard.envelope &&
          dashboard.workOrders.length > 0 &&
          (!parsedPreset.success ||
            dashboard.envelope.industryPreset === requestedPreset)
        ) {
          const focusWo =
            dashboard.workOrders.find(
              (w) => w.verdict === 'INTERLOCK_TRIPPED'
            ) ?? dashboard.workOrders[0];
          bundle = buildBundleFromSnapshotWorkOrder(
            focusWo,
            dashboard.envelope,
            dashboard.assets,
            dashboard.workOrders
          );
        } else if (
          !dashboard.envelope ||
          (parsedPreset.success &&
            dashboard.envelope.industryPreset !== requestedPreset)
        ) {
          const memBundle = buildPresetBundle(requestedPreset, options?.nowUtc);
          const focusWo =
            memBundle.workOrders.find(
              (w) => w.verdict === 'INTERLOCK_TRIPPED'
            ) ?? memBundle.workOrders[0];
          if (focusWo) {
            bundle = buildBundleFromSnapshotWorkOrder(
              focusWo,
              memBundle.envelope,
              memBundle.assets,
              memBundle.workOrders
            );
          }
        }
      }
    }
  }

  if (!bundle) {
    return {
      ok: false,
      found: false,
      issueKey: issueKey || 'UNSPECIFIED',
      envelopeId: null,
      cooldownMinutes: 0,
      activeEquipmentLocks: [],
      peerLotoWorkOrders: [],
      missingRequiredIsolations: [],
      promptInjectionDetected: payloadInjection.detected,
      securityAuditNote: payloadInjection.reason,
    };
  }

  const { workOrder, envelope, assets, peerWorkOrders } = bundle;
  const cooldownMs = Math.max(0, envelope.cooldownMs);

  const activeEquipmentLocks = assets
    .filter((a) => a.lotoLockActive)
    .map((asset) => {
      const collides =
        asset.lotoHolderWo !== workOrder.issueKey &&
        workOrder.windowStartUtc < asset.lotoEndUtc + cooldownMs &&
        asset.lotoStartUtc < workOrder.windowEndUtc + cooldownMs;
      return {
        assetId: asset.assetId,
        assetName: asset.assetName,
        holderWo: asset.lotoHolderWo,
        lotoStartUtc: asset.lotoStartUtc,
        lotoEndUtc: asset.lotoEndUtc,
        effectiveClearAfterCooldownUtc: asset.lotoEndUtc + cooldownMs,
        collidesWithTarget: collides,
      };
    });

  const peerLotoWorkOrders = peerWorkOrders
    .filter((p) => p.issueKey !== workOrder.issueKey && p.holdsLotoLock)
    .map((peer) => ({
      issueKey: peer.issueKey,
      windowStartUtc: peer.windowStartUtc,
      windowEndUtc: peer.windowEndUtc,
      collidesWithTarget:
        workOrder.windowStartUtc < peer.windowEndUtc + cooldownMs &&
        peer.windowStartUtc < workOrder.windowEndUtc + cooldownMs,
    }));

  const missingRequiredIsolations = envelope.requiredIsolations.filter(
    (reqId) => {
      const found = assets.find((a) => a.assetId === reqId);
      return !found || !found.isIsolated;
    }
  );

  return {
    ok: true,
    found: true,
    issueKey: workOrder.issueKey,
    envelopeId: envelope.envelopeId,
    cooldownMinutes: Math.round(cooldownMs / 60_000),
    activeEquipmentLocks,
    peerLotoWorkOrders,
    missingRequiredIsolations,
    promptInjectionDetected:
      payloadInjection.detected || bundle.evaluation.promptInjectionDetected,
    securityAuditNote:
      payloadInjection.reason ?? bundle.evaluation.promptInjectionAuditNote,
  };
}

export async function simulateSafeSwitchingWindowAction(
  payload: Record<string, unknown> | null | undefined,
  context?: TenantInstallationContext | null,
  options?: RovoActionOptions
): Promise<{
  ok: boolean;
  found: boolean;
  issueKey: string;
  remediationPlan: SafeRemediationPlan | null;
  simulatedCandidateVerdict: string;
  simulatedCandidateReasons: string[];
  candidateLoadAmps: number | null;
  recommendedCurrentA: number | null;
  recommendedWindowStartIso: string | null;
  recommendedWindowEndIso: string | null;
  promptInjectionDetected: boolean;
  securityAuditNote: string | null;
}> {
  const issueKey = resolveContextualIssueKey(payload, context);
  const payloadInjection = detectPayloadPromptInjection(payload);

  const rawCandidateCurrent =
    payload?.candidateLoadAmps ??
    payload?.candidateCurrentA ??
    payload?.desiredCurrentA;
  const hasCandidateCurrent =
    rawCandidateCurrent !== undefined &&
    rawCandidateCurrent !== null &&
    String(rawCandidateCurrent).trim() !== '';
  const candidateCurrentA = hasCandidateCurrent
    ? Number(rawCandidateCurrent)
    : undefined;

  const bundle = await resolveTargetBundleForAction(issueKey, context, options);
  if (!bundle) {
    return {
      ok: false,
      found: false,
      issueKey: issueKey || 'UNSPECIFIED',
      remediationPlan: null,
      simulatedCandidateVerdict: 'INTERLOCK_TRIPPED',
      simulatedCandidateReasons: ['UNBOUND_WORK_ORDER'],
      candidateLoadAmps:
        candidateCurrentA !== undefined && Number.isFinite(candidateCurrentA)
          ? candidateCurrentA
          : null,
      recommendedCurrentA: null,
      recommendedWindowStartIso: null,
      recommendedWindowEndIso: null,
      promptInjectionDetected: payloadInjection.detected,
      securityAuditNote: payloadInjection.reason,
    };
  }

  const remediationPlan = computeSafeRemediationPlan({
    workOrder: bundle.workOrder,
    envelope: bundle.envelope,
    assets: bundle.assets,
    peerWorkOrders: bundle.peerWorkOrders,
    evaluationTimeUtc: bundle.workOrder.windowStartUtc,
  });

  const testCurrentMa =
    candidateCurrentA !== undefined
      ? Number.isFinite(candidateCurrentA)
        ? Math.round(candidateCurrentA * 1000)
        : Number.NaN
      : remediationPlan.recommendedCurrentMa;

  const simulatedEval = evaluateWorkOrderInterlock({
    workOrder: {
      ...bundle.workOrder,
      boundSopVersion: remediationPlan.recommendedBoundSopVersion,
      plannedCurrentMa: testCurrentMa,
      plannedVoltageMv: remediationPlan.recommendedVoltageMv,
      plannedTempCentiC: remediationPlan.recommendedTempCentiC,
      windowStartUtc: remediationPlan.recommendedWindowStartUtc,
      windowEndUtc: remediationPlan.recommendedWindowEndUtc,
    },
    envelope: bundle.envelope,
    assets: bundle.assets.map((asset) => ({
      ...asset,
      isIsolated: remediationPlan.missingIsolationAssetIds.includes(
        asset.assetId
      )
        ? true
        : asset.isIsolated,
      calibrationExpiresAtUtc:
        remediationPlan.expiredCalibrationAssetIds.includes(asset.assetId)
          ? remediationPlan.recommendedCalibrationExpiresAtUtc
          : asset.calibrationExpiresAtUtc,
    })),
    peerWorkOrders: bundle.peerWorkOrders,
    evaluationTimeUtc: remediationPlan.recommendedWindowStartUtc,
  });

  return {
    ok: true,
    found: true,
    issueKey: bundle.workOrder.issueKey,
    remediationPlan,
    simulatedCandidateVerdict: simulatedEval.verdict,
    simulatedCandidateReasons: simulatedEval.reasons,
    candidateLoadAmps: Number.isFinite(testCurrentMa)
      ? Number((testCurrentMa / 1000).toFixed(2))
      : null,
    recommendedCurrentA: Number(
      (remediationPlan.recommendedCurrentMa / 1000).toFixed(2)
    ),
    recommendedWindowStartIso: new Date(
      remediationPlan.recommendedWindowStartUtc
    ).toISOString(),
    recommendedWindowEndIso: new Date(
      remediationPlan.recommendedWindowEndUtc
    ).toISOString(),
    promptInjectionDetected:
      payloadInjection.detected || bundle.evaluation.promptInjectionDetected,
    securityAuditNote:
      payloadInjection.reason ?? bundle.evaluation.promptInjectionAuditNote,
  };
}

export async function createCalibrationRemediationTaskAction(
  payload: Record<string, unknown> | null | undefined,
  context?: TenantInstallationContext | null,
  options?: RovoActionOptions
): Promise<{
  ok: boolean;
  created: boolean;
  overrideRejected: boolean;
  blockedIssueKey: string;
  targetAssetId: string | null;
  remediationIssueKey: string | null;
  mode: 'JIRA_CREATED' | 'VIRTUAL_SQL_RECORDED' | 'REJECTED';
  summary: string;
  linkedToBlockedWorkOrder?: boolean;
  authMode: RovoJiraAuthMode;
}> {
  const blockedIssueKey = resolveContextualIssueKey(payload, context);
  const requestedAssetId = String(payload?.assetId ?? '')
    .trim()
    .toUpperCase();
  const payloadInjection = detectPayloadPromptInjection(payload);
  let authMode: RovoJiraAuthMode = 'AS_USER';

  if (payloadInjection.detected) {
    return {
      ok: false,
      created: false,
      overrideRejected: true,
      blockedIssueKey: blockedIssueKey || 'UNSPECIFIED',
      targetAssetId: requestedAssetId || null,
      remediationIssueKey: null,
      mode: 'REJECTED',
      summary:
        payloadInjection.reason ??
        'Safety waiver rejected by deterministic InterlockForge policy.',
      authMode,
    };
  }

  // Write action: initialize cold tenant SQL once ONLY if completely empty; never overwrite populated SQL.
  const currentDashboard = await getDashboardStateFromSql(
    context,
    {},
    options?.repositoryOptions
  );
  if (!currentDashboard.envelope) {
    await seedPresetInSql(
      context,
      'SUBSTATION_22KV',
      undefined,
      options?.repositoryOptions
    );
  }

  const bundle = await resolveTargetBundleForAction(
    blockedIssueKey,
    context,
    options
  );
  if (!bundle) {
    return {
      ok: false,
      created: false,
      overrideRejected: false,
      blockedIssueKey: blockedIssueKey || 'UNSPECIFIED',
      targetAssetId: requestedAssetId || null,
      remediationIssueKey: null,
      mode: 'REJECTED',
      summary: `Blocked work order ${blockedIssueKey || 'UNSPECIFIED'} was not found in Forge SQL.`,
      authMode,
    };
  }

  const horizon = Math.max(
    bundle.workOrder.windowStartUtc,
    bundle.workOrder.windowEndUtc
  );
  const matchedRequestedAsset = requestedAssetId
    ? bundle.assets.find((a) => a.assetId.toUpperCase() === requestedAssetId)
    : undefined;

  if (requestedAssetId && !matchedRequestedAsset) {
    return {
      ok: false,
      created: false,
      overrideRejected: false,
      blockedIssueKey: bundle.workOrder.issueKey,
      targetAssetId: requestedAssetId,
      remediationIssueKey: null,
      mode: 'REJECTED',
      summary: `Asset ${requestedAssetId} is not registered under envelope ${bundle.envelope.envelopeId} for work order ${bundle.workOrder.issueKey}.`,
      authMode,
    };
  }

  const horizonExpiredAsset = bundle.assets.find(
    (a) => a.calibrationExpiresAtUtc <= horizon
  );

  if (
    !requestedAssetId &&
    !horizonExpiredAsset &&
    !bundle.evaluation.reasons.includes('CALIBRATION_EXPIRED')
  ) {
    return {
      ok: false,
      created: false,
      overrideRejected: false,
      blockedIssueKey: bundle.workOrder.issueKey,
      targetAssetId: null,
      remediationIssueKey: null,
      mode: 'REJECTED',
      summary: `Work order ${bundle.workOrder.issueKey} has no expired equipment calibration within its switching window.`,
      authMode,
    };
  }

  const expiredAsset =
    matchedRequestedAsset ?? horizonExpiredAsset ?? bundle.assets[0];

  const targetAssetId =
    expiredAsset?.assetId ?? (requestedAssetId || 'ASSET-UNKNOWN');
  const taskSummary = `Metrology Recalibration Required: ${targetAssetId} (${expiredAsset?.calibrationCertId ?? 'CERT-EXPIRED'}) blocking ${bundle.workOrder.issueKey}`;

  const derivedProjectKey = resolveTargetProjectKey(
    payload,
    bundle.workOrder.issueKey,
    bundle.workOrder.isVirtual,
    context
  );

  const nowUtc =
    options?.nowUtc !== undefined && Number.isFinite(options.nowUtc)
      ? options.nowUtc
      : Math.max(FIXED_SCENARIO_BASE_UTC, Date.now());

  if (derivedProjectKey) {
    try {
      const metaCall = await requestJiraWithMcpFallback(
        route`/rest/api/3/issue/createmeta/${derivedProjectKey}/issuetypes`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        options
      );
      if (metaCall.authMode === 'AS_APP_FALLBACK') {
        authMode = 'AS_APP_FALLBACK';
      }
      const metaRes = metaCall.response;

      if (metaRes.ok) {
        const metaJson = (await metaRes.json()) as Record<string, unknown>;
        const selectedIssueType = selectStandardJiraIssueType(metaJson);

        if (selectedIssueType?.id) {
          const adfDescription = {
            version: 1,
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: sanitizeAdfText(
                      `Metrology recalibration task created for ${targetAssetId} under envelope ${bundle.envelope.envelopeId} (${bundle.envelope.siteCode}) to clear HOLD_CALIBRATION on ${bundle.workOrder.issueKey}.`
                    ),
                  },
                ],
              },
            ],
          };

          const createCall = await requestJiraWithMcpFallback(
            route`/rest/api/3/issue`,
            {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                fields: {
                  project: { key: derivedProjectKey },
                  issuetype: { id: String(selectedIssueType.id) },
                  summary: taskSummary,
                  description: adfDescription,
                },
              }),
            },
            options
          );
          if (createCall.authMode === 'AS_APP_FALLBACK') {
            authMode = 'AS_APP_FALLBACK';
          }
          const createRes = createCall.response;

          if (createRes.ok) {
            const created = (await createRes.json()) as Record<string, unknown>;
            const createdKey = String(created?.key ?? '')
              .trim()
              .toUpperCase();
            if (createdKey) {
              let linkedToBlockedWorkOrder = false;
              const canLinkRealIssue =
                !bundle.workOrder.isVirtual &&
                !isReservedSyntheticSeedKey(bundle.workOrder.issueKey) &&
                /^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(bundle.workOrder.issueKey);

              if (canLinkRealIssue) {
                try {
                  const linkCall = await requestJiraWithMcpFallback(
                    route`/rest/api/3/issueLink`,
                    {
                      method: 'POST',
                      headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({
                        type: { name: 'Blocks' },
                        inwardIssue: { key: createdKey },
                        outwardIssue: { key: bundle.workOrder.issueKey },
                      }),
                    },
                    options
                  );
                  if (linkCall.authMode === 'AS_APP_FALLBACK') {
                    authMode = 'AS_APP_FALLBACK';
                  }
                  linkedToBlockedWorkOrder = Boolean(linkCall.response?.ok);
                } catch {
                  linkedToBlockedWorkOrder = false;
                }
              }

              await recordInterlockEvent(
                context,
                {
                  eventId: fitPrimaryKey64(
                    'EVT-CAL-TASK-',
                    `${createdKey}-${nowUtc}`,
                    64
                  ),
                  issueKey: bundle.workOrder.issueKey,
                  envelopeId: bundle.envelope.envelopeId,
                  eventType: 'CALIBRATION_REMEDIATION_CREATED',
                  verdict: bundle.evaluation.verdict,
                  semanticDigest: computeSemanticEventDigest(
                    bundle.workOrder.issueKey,
                    `CAL_TASK_${createdKey}`,
                    bundle.workOrder.boundSopVersion,
                    bundle.evaluation.verdict
                  ),
                  detailJson: JSON.stringify({
                    remediationIssueKey: createdKey,
                    targetAssetId,
                    linkedToBlockedWorkOrder,
                    selectedIssueTypeId: selectedIssueType.id,
                    authMode,
                  }),
                  createdAtUtc: nowUtc,
                },
                options?.repositoryOptions
              );

              return {
                ok: true,
                created: true,
                overrideRejected: false,
                blockedIssueKey: bundle.workOrder.issueKey,
                targetAssetId,
                remediationIssueKey: createdKey,
                mode: 'JIRA_CREATED',
                summary: taskSummary,
                linkedToBlockedWorkOrder,
                authMode,
              };
            }
          }
        }
      }
    } catch {
      // Seamlessly fall back to Forge SQL virtual remediation event below.
    }
  }

  const virtualTaskKey = `CAL-${targetAssetId.replace(/[^A-Z0-9]/g, '').slice(-6) || '204'}`;
  await recordInterlockEvent(
    context,
    {
      eventId: fitPrimaryKey64(
        'EVT-CAL-VIRTUAL-',
        `${bundle.workOrder.issueKey}-${nowUtc}`,
        64
      ),
      issueKey: bundle.workOrder.issueKey,
      envelopeId: bundle.envelope.envelopeId,
      eventType: 'CALIBRATION_REMEDIATION_CREATED',
      verdict: bundle.evaluation.verdict,
      semanticDigest: computeSemanticEventDigest(
        bundle.workOrder.issueKey,
        `CAL_TASK_${virtualTaskKey}`,
        bundle.workOrder.boundSopVersion,
        bundle.evaluation.verdict
      ),
      detailJson: JSON.stringify({
        remediationIssueKey: virtualTaskKey,
        targetAssetId,
        virtual: true,
        authMode,
      }),
      createdAtUtc: nowUtc,
    },
    options?.repositoryOptions
  );

  return {
    ok: true,
    created: true,
    overrideRejected: false,
    blockedIssueKey: bundle.workOrder.issueKey,
    targetAssetId,
    remediationIssueKey: virtualTaskKey,
    mode: 'VIRTUAL_SQL_RECORDED',
    summary: taskSummary,
    authMode,
  };
}
