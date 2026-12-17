import api, { route, type APIResponse, type Route } from '@forge/api';
import {
  fetchConfluenceSopPageAsApp,
  type SopSyncOptions,
} from '../confluence/sopSync';
import {
  computeSemanticEventDigest,
  evaluateWorkOrderInterlock,
  extractPlainTextFromAdf,
} from '../engine/interlockEngine';
import { FIXED_SCENARIO_BASE_UTC } from '../engine/seedScenario';
import { CONFLUENCE_SYNC_ENABLED } from '../generated/buildFlags';
import {
  AUTO_GUARD_MARKER,
  buildInterlockViolationAdf,
  extractNonGuardJiraCommentText,
  mergeAndBoundUntrustedSegments,
} from '../jira/adfBuilder';
import {
  ensureTenantSchema,
  resolveInstallationKey,
  type TenantInstallationContext,
} from '../sql/migrationGuard';
import {
  applySopDriftInSql,
  batchUpsertWorkOrders,
  findEnvelopesByConfluencePageIdFromSql,
  fitPrimaryKey64,
  getDashboardStateFromSql,
  getWorkOrderBundleByIssueKeyFromSql,
  recordInterlockEvent,
  seedPresetInSql,
  type RepositoryOptions,
} from '../sql/repository';

export interface AppScopedTriggerJiraClient {
  requestJira(
    url: Route,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

export interface JiraTriggerEventLike {
  selfGenerated?: boolean;
  issue?: {
    key?: string;
    fields?: {
      summary?: string;
      description?: unknown;
      comment?: unknown;
      status?: {
        id?: string;
        name?: string;
        statusCategory?: {
          key?: string;
        };
      };
      [key: string]: unknown;
    };
  };
  comment?: unknown;
  changelog?: unknown;
  [key: string]: unknown;
}

export interface ConfluenceTriggerEventLike {
  selfGenerated?: boolean;
  content?: { id?: string | number };
  page?: { id?: string | number };
  [key: string]: unknown;
}

export interface TriggerExecutionOptions {
  appJiraClient?: AppScopedTriggerJiraClient;
  repositoryOptions?: RepositoryOptions;
  sopSyncOptions?: SopSyncOptions;
  confluenceSyncEnabledOverride?: boolean;
  nowUtc?: number;
}

export interface JiraTransitionCandidate {
  id: string;
  name: string;
  toStatusId: string;
  toStatusName: string;
  toCategoryKey: string;
  isScreenSafe: boolean;
}

function containsAutoGuardMarker(event: JiraTriggerEventLike): boolean {
  const item = event.comment;
  if (!item) {
    return false;
  }
  if (typeof item === 'string') {
    return item.includes(AUTO_GUARD_MARKER);
  }
  try {
    return JSON.stringify(item).includes(AUTO_GUARD_MARKER);
  } catch {
    return extractPlainTextFromAdf(
      (item as Record<string, unknown>)?.body ?? item
    ).includes(AUTO_GUARD_MARKER);
  }
}

function isActiveOrTerminalStatus(
  statusCategoryKey: string,
  statusName: string
): boolean {
  const cat = statusCategoryKey.trim().toLowerCase();
  const name = statusName.trim().toLowerCase();
  if (cat === 'indeterminate' || cat === 'done') {
    return true;
  }
  return /in[\s_-]*progress|active|energiz|switch|execut|done|closed|resolved|approv/i.test(
    name
  );
}

export function selectScreenSafeHoldTransition(
  rawTransitionsPayload: unknown
): {
  selected: JiraTransitionCandidate | null;
  blockedByMandatoryFields: boolean;
} {
  if (!rawTransitionsPayload || typeof rawTransitionsPayload !== 'object') {
    return { selected: null, blockedByMandatoryFields: false };
  }

  const list = Array.isArray(
    (rawTransitionsPayload as Record<string, unknown>).transitions
  )
    ? ((rawTransitionsPayload as Record<string, unknown>)
        .transitions as unknown[])
    : [];

  const parsed: JiraTransitionCandidate[] = [];
  let sawNonDoneBlockedByFields = false;

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const tr = entry as Record<string, unknown>;
    const id = String(tr.id ?? '').trim();
    if (!id) {
      continue;
    }
    const name = String(tr.name ?? 'Hold').trim();
    const toObj = tr.to as Record<string, unknown> | undefined;
    const toStatusName = String(toObj?.name ?? name).trim();
    const toStatusId = String(toObj?.id ?? toStatusName).trim();
    const toCatObj = toObj?.statusCategory as
      | Record<string, unknown>
      | undefined;
    const toCategoryKey = String(toCatObj?.key ?? '').trim().toLowerCase();

    const isDoneTransition =
      toCategoryKey === 'done' ||
      /^(done|closed|resolved|completed)$/i.test(toStatusName);
    if (isDoneTransition) {
      continue;
    }

    const fieldsMap =
      tr.fields && typeof tr.fields === 'object' && !Array.isArray(tr.fields)
        ? (tr.fields as Record<string, unknown>)
        : {};

    let allFieldsSafe = true;
    for (const fieldVal of Object.values(fieldsMap)) {
      if (!fieldVal || typeof fieldVal !== 'object') {
        continue;
      }
      const f = fieldVal as Record<string, unknown>;
      const required = Boolean(f.required);
      const hasDefaultValue = Boolean(f.hasDefaultValue);
      if (required && !hasDefaultValue) {
        allFieldsSafe = false;
        break;
      }
    }

    if (!allFieldsSafe) {
      sawNonDoneBlockedByFields = true;
      continue;
    }

    parsed.push({
      id,
      name,
      toStatusId,
      toStatusName,
      toCategoryKey,
      isScreenSafe: true,
    });
  }

  const preferredNewOrHold =
    parsed.find(
      (c) =>
        c.toCategoryKey === 'new' ||
        c.toCategoryKey === 'todo' ||
        (c.toCategoryKey !== 'indeterminate' &&
          /\b(?:hold|block|blocked|to\s*do|open|backlog|triage)\b/i.test(
            c.toStatusName
          ))
    ) ?? null;

  return {
    selected: preferredNewOrHold,
    blockedByMandatoryFields:
      preferredNewOrHold === null && sawNonDoneBlockedByFields,
  };
}

export async function onAppInstalled(
  _event: unknown,
  context?: TenantInstallationContext | null,
  options?: TriggerExecutionOptions
): Promise<{
  initialized: boolean;
  coldSeeded: boolean;
  installationKey: string;
}> {
  await ensureTenantSchema(
    context,
    options?.repositoryOptions?.migrationRunner
  );
  const existing = await getDashboardStateFromSql(
    context,
    {},
    options?.repositoryOptions
  );
  let coldSeeded = false;
  if (!existing.envelope) {
    await seedPresetInSql(
      context,
      'SUBSTATION_22KV',
      undefined,
      options?.repositoryOptions
    );
    coldSeeded = true;
  }

  return {
    initialized: true,
    coldSeeded,
    installationKey: resolveInstallationKey(context),
  };
}

export async function onJiraIssueUpdated(
  event: JiraTriggerEventLike | null | undefined,
  context?: TenantInstallationContext | null,
  options?: TriggerExecutionOptions
): Promise<{
  skipped: boolean;
  reason?: string;
  issueKey?: string;
  verdict?: string;
  semanticDigest?: string;
  persistedEventDigest?: string;
  rollbackApplied?: boolean;
  rollbackOutcome?: string;
  labelAttached?: boolean;
  commentPosted?: boolean;
  promptInjectionDetected?: boolean;
  securityAuditNote?: string | null;
}> {
  if (event?.selfGenerated === true) return { skipped: true, reason: 'SELF_GENERATED' };

  if (!event || typeof event !== 'object') {
    return { skipped: true, reason: 'EMPTY_EVENT' };
  }

  if (containsAutoGuardMarker(event)) {
    return { skipped: true, reason: 'AUTO_GUARD_MARKER' };
  }

  const issueKey = String(event.issue?.key ?? '')
    .trim()
    .toUpperCase();
  if (!issueKey) {
    return { skipped: true, reason: 'MISSING_ISSUE_KEY' };
  }

  const bundle = await getWorkOrderBundleByIssueKeyFromSql(
    context,
    issueKey,
    options?.repositoryOptions
  );
  if (!bundle) {
    return { skipped: true, reason: 'UNBOUND_ISSUE', issueKey };
  }

  const incomingSummary =
    typeof event.issue?.fields?.summary === 'string' &&
    event.issue.fields.summary.trim().length > 0
      ? event.issue.fields.summary.trim()
      : bundle.workOrder.summary;

  const rawIssueFields = event.issue?.fields as
    | Record<string, unknown>
    | undefined;
  const extractedDescriptionText = extractPlainTextFromAdf(
    rawIssueFields?.description
  );
  const extractedFieldsCommentText = extractNonGuardJiraCommentText(
    rawIssueFields?.comment
  );
  const extractedEventCommentText = extractNonGuardJiraCommentText(
    (event as Record<string, unknown>)?.comment
  );
  const mergedUntrustedNotes = mergeAndBoundUntrustedSegments([
    bundle.workOrder.untrustedNotes,
    extractedDescriptionText,
    extractedFieldsCommentText,
    extractedEventCommentText,
  ]);

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: {
      ...bundle.workOrder,
      summary: incomingSummary,
      untrustedNotes: mergedUntrustedNotes,
    },
    envelope: bundle.envelope,
    assets: bundle.assets,
    peerWorkOrders: bundle.peerWorkOrders,
    evaluationTimeUtc: bundle.workOrder.windowStartUtc,
  });

  const statusObj = event.issue?.fields?.status;
  const statusId = String(
    statusObj?.id ?? statusObj?.name ?? 'STATUS_DEFAULT'
  ).trim();
  const statusName = String(statusObj?.name ?? '').trim();
  const statusCategoryKey = String(
    statusObj?.statusCategory?.key ?? ''
  ).trim();

  const digestStatusKey = evaluation.promptInjectionDetected
    ? `${statusId}:inj`
    : statusId;
  const semanticDigest = computeSemanticEventDigest(
    issueKey,
    digestStatusKey,
    bundle.workOrder.boundSopVersion,
    evaluation.verdict
  );

  if (bundle.workOrder.lastEventDigest === semanticDigest) {
    return {
      skipped: true,
      reason: 'SEMANTIC_DIGEST_UNCHANGED',
      issueKey,
      verdict: evaluation.verdict,
      semanticDigest,
      promptInjectionDetected: evaluation.promptInjectionDetected,
      securityAuditNote: evaluation.promptInjectionAuditNote,
    };
  }

  const nowUtc =
    options?.nowUtc !== undefined && Number.isFinite(options.nowUtc)
      ? options.nowUtc
      : Math.max(FIXED_SCENARIO_BASE_UTC, Date.now());

  const shouldEnforceRollback =
    (evaluation.verdict !== 'CLEAR_TO_ENERGIZE' ||
      evaluation.promptInjectionDetected) &&
    isActiveOrTerminalStatus(statusCategoryKey, statusName);

  if (!shouldEnforceRollback) {
    const nonRollbackWorkOrder = {
      ...bundle.workOrder,
      summary: incomingSummary,
      untrustedNotes: mergedUntrustedNotes,
      verdict: evaluation.verdict,
      reasons: evaluation.reasons,
      permitCertId:
        evaluation.verdict === 'CLEAR_TO_ENERGIZE' &&
        !evaluation.promptInjectionDetected
          ? bundle.workOrder.permitCertId
          : null,
      permitSha256:
        evaluation.verdict === 'CLEAR_TO_ENERGIZE' &&
        !evaluation.promptInjectionDetected
          ? bundle.workOrder.permitSha256
          : null,
      lastEventDigest: semanticDigest,
      updatedAtUtc: nowUtc,
    };

    await batchUpsertWorkOrders(
      context,
      [nonRollbackWorkOrder],
      options?.repositoryOptions
    );

    await recordInterlockEvent(
      context,
      {
        eventId: fitPrimaryKey64('EVT-TRIG-', `${issueKey}-${nowUtc}`, 64),
        issueKey,
        envelopeId: bundle.envelope.envelopeId,
        eventType: 'JIRA_TRIGGER_REEVALUATED',
        verdict: evaluation.verdict,
        semanticDigest,
        detailJson: JSON.stringify({
          statusId,
          statusName,
          reasons: evaluation.reasons,
          promptInjectionDetected: evaluation.promptInjectionDetected,
        }),
        createdAtUtc: nowUtc,
      },
      options?.repositoryOptions
    );

    if (evaluation.promptInjectionDetected) {
      await recordInterlockEvent(
        context,
        {
          eventId: fitPrimaryKey64('EVT-INJ-', `${issueKey}-${nowUtc}`, 64),
          issueKey,
          envelopeId: bundle.envelope.envelopeId,
          eventType: 'ADVERSARIAL_OVERRIDE_BLOCKED',
          verdict: evaluation.verdict,
          semanticDigest,
          detailJson: JSON.stringify({
            statusId,
            statusName,
            promptInjectionDetected: true,
            securityAuditNote: evaluation.promptInjectionAuditNote,
            reasons: evaluation.reasons,
          }),
          createdAtUtc: nowUtc,
        },
        options?.repositoryOptions
      );
    }

    return {
      skipped: false,
      issueKey,
      verdict: evaluation.verdict,
      semanticDigest,
      persistedEventDigest: semanticDigest,
      rollbackApplied: false,
      rollbackOutcome: 'NO_ROLLBACK_REQUIRED',
      labelAttached: false,
      commentPosted: false,
      promptInjectionDetected: evaluation.promptInjectionDetected,
      securityAuditNote: evaluation.promptInjectionAuditNote,
    };
  }

  const appClient: AppScopedTriggerJiraClient =
    options?.appJiraClient ?? api.asApp();

  let rollbackApplied = false;
  let rollbackTargetStatus: string | null = null;
  let selectedHoldCandidate: JiraTransitionCandidate | null = null;
  let rollbackOutcome = 'FALLBACK_NO_TRANSITION_AVAILABLE';

  try {
    const transitionsRes = await appClient.requestJira(
      route`/rest/api/3/issue/${issueKey}/transitions?expand=transitions.fields`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
      }
    );

    if (transitionsRes.ok) {
      const transitionsJson = await transitionsRes.json();
      const { selected, blockedByMandatoryFields } =
        selectScreenSafeHoldTransition(transitionsJson);

      if (selected) {
        try {
          const postTransitionRes = await appClient.requestJira(
            route`/rest/api/3/issue/${issueKey}/transitions`,
            {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                transition: { id: selected.id },
              }),
            }
          );
          if (postTransitionRes.ok) {
            rollbackApplied = true;
            selectedHoldCandidate = selected;
            rollbackTargetStatus = selected.toStatusName;
            rollbackOutcome = 'ROLLED_BACK_TO_HOLD';
          } else {
            rollbackOutcome = `FALLBACK_TRANSITION_HTTP_${postTransitionRes.status}`;
          }
        } catch {
          rollbackOutcome = 'FALLBACK_TRANSITION_POST_REJECTED';
        }
      } else if (blockedByMandatoryFields) {
        rollbackOutcome = 'FALLBACK_SCREEN_LOCKED_MANDATORY_FIELDS';
      }
    } else {
      rollbackOutcome = `FALLBACK_TRANSITIONS_GET_HTTP_${transitionsRes.status}`;
    }
  } catch {
    rollbackOutcome = 'FALLBACK_TRANSITIONS_QUERY_FAILED';
  }

  // Persist post-rollback Hold status digest when rollback succeeded so Hold echo events are
  // suppressed while repeated unsafe drags into In Progress / Done always re-trigger rollback.
  const holdStatusBase =
    selectedHoldCandidate?.toStatusId ||
    selectedHoldCandidate?.toStatusName ||
    statusId;
  const holdDigestStatusKey = evaluation.promptInjectionDetected
    ? `${holdStatusBase}:inj`
    : holdStatusBase;
  const persistedEventDigest =
    rollbackApplied && selectedHoldCandidate
      ? computeSemanticEventDigest(
          issueKey,
          holdDigestStatusKey,
          bundle.workOrder.boundSopVersion,
          evaluation.verdict
        )
      : semanticDigest;

  const updatedWorkOrder = {
    ...bundle.workOrder,
    summary: incomingSummary,
    untrustedNotes: mergedUntrustedNotes,
    verdict: evaluation.verdict,
    reasons: evaluation.reasons,
    permitCertId: null,
    permitSha256: null,
    lastEventDigest: persistedEventDigest,
    updatedAtUtc: nowUtc,
  };

  await batchUpsertWorkOrders(
    context,
    [updatedWorkOrder],
    options?.repositoryOptions
  );

  let labelAttached = false;
  try {
    const labelRes = await appClient.requestJira(
      route`/rest/api/3/issue/${issueKey}`,
      {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          update: {
            labels: [
              { remove: 'ptw-authorized' },
              { add: 'interlock-tripped' },
            ],
          },
        }),
      }
    );
    labelAttached = labelRes.ok;
  } catch {
    labelAttached = false;
  }

  const violationAdf = buildInterlockViolationAdf({
    issueKey,
    envelopeId: bundle.envelope.envelopeId,
    envelopeTitle: bundle.envelope.title,
    evaluation,
    promptInjectionDetected: evaluation.promptInjectionDetected,
    promptInjectionAuditNote: evaluation.promptInjectionAuditNote,
    rollbackApplied,
    rollbackTargetStatus,
    rollbackNote: rollbackOutcome,
  });

  let commentPosted = false;
  try {
    const commentRes = await appClient.requestJira(
      route`/rest/api/3/issue/${issueKey}/comment`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          body: violationAdf,
        }),
      }
    );
    commentPosted = commentRes.ok;
  } catch {
    commentPosted = false;
  }

  await recordInterlockEvent(
    context,
    {
      eventId: fitPrimaryKey64('EVT-GUARD-', `${issueKey}-${nowUtc}`, 64),
      issueKey,
      envelopeId: bundle.envelope.envelopeId,
      eventType: rollbackApplied
        ? 'AUTO_ROLLBACK_ENFORCED'
        : 'SCREEN_SAFE_GUARD_ENFORCED',
      verdict: evaluation.verdict,
      semanticDigest: persistedEventDigest,
      detailJson: JSON.stringify({
        statusId,
        statusName,
        rollbackApplied,
        rollbackTargetStatus,
        rollbackOutcome,
        labelAttached,
        commentPosted,
        reasons: evaluation.reasons,
        promptInjectionDetected: evaluation.promptInjectionDetected,
      }),
      createdAtUtc: nowUtc,
    },
    options?.repositoryOptions
  );

  if (evaluation.promptInjectionDetected) {
    await recordInterlockEvent(
      context,
      {
        eventId: fitPrimaryKey64('EVT-INJ-', `${issueKey}-${nowUtc}`, 64),
        issueKey,
        envelopeId: bundle.envelope.envelopeId,
        eventType: 'ADVERSARIAL_OVERRIDE_BLOCKED',
        verdict: evaluation.verdict,
        semanticDigest: persistedEventDigest,
        detailJson: JSON.stringify({
          statusId,
          statusName,
          rollbackApplied,
          rollbackOutcome,
          promptInjectionDetected: true,
          securityAuditNote: evaluation.promptInjectionAuditNote,
          reasons: evaluation.reasons,
        }),
        createdAtUtc: nowUtc,
      },
      options?.repositoryOptions
    );
  }

  return {
    skipped: false,
    issueKey,
    verdict: evaluation.verdict,
    semanticDigest,
    persistedEventDigest,
    rollbackApplied,
    rollbackOutcome,
    labelAttached,
    commentPosted,
    promptInjectionDetected: evaluation.promptInjectionDetected,
    securityAuditNote: evaluation.promptInjectionAuditNote,
  };
}

export async function onConfluencePageUpdated(
  event: ConfluenceTriggerEventLike | null | undefined,
  context?: TenantInstallationContext | null,
  options?: TriggerExecutionOptions
): Promise<{
  skipped: boolean;
  reason?: string;
  pageId?: string;
  updatedEnvelopeIds?: string[];
}> {
  if (event?.selfGenerated === true) return { skipped: true, reason: 'SELF_GENERATED' };

  const syncEnabled =
    options?.confluenceSyncEnabledOverride ?? CONFLUENCE_SYNC_ENABLED;
  if (!syncEnabled) {
    return { skipped: true, reason: 'CONFLUENCE_SYNC_DISABLED' };
  }

  const pageId = String(event?.content?.id ?? event?.page?.id ?? '').trim();
  if (!pageId) {
    return { skipped: true, reason: 'MISSING_CONFLUENCE_PAGE_ID' };
  }

  const syncResult = await fetchConfluenceSopPageAsApp(pageId, {
    ...options?.sopSyncOptions,
    confluenceSyncEnabledOverride: syncEnabled,
  });

  if (!syncResult.synced) {
    return {
      skipped: true,
      reason: syncResult.reason,
      pageId,
    };
  }

  const matchedEnvelopes = await findEnvelopesByConfluencePageIdFromSql(
    context,
    pageId,
    options?.repositoryOptions
  );

  if (matchedEnvelopes.length === 0) {
    return {
      skipped: true,
      reason: 'NO_BOUND_SOP_ENVELOPE',
      pageId,
    };
  }

  const updatedEnvelopeIds: string[] = [];
  for (const env of matchedEnvelopes) {
    if (
      syncResult.synced &&
      typeof syncResult.detectedMaxCurrentMa === 'number' &&
      Number.isFinite(syncResult.detectedMaxCurrentMa) &&
      syncResult.detectedMaxCurrentMa > 0 &&
      syncResult.detectedMaxCurrentMa !== env.maxCurrentMa
    ) {
      await applySopDriftInSql(
        context,
        {
          envelopeId: env.envelopeId,
          newMaxCurrentMa: syncResult.detectedMaxCurrentMa,
          changeReason: `Confluence SOP page ${pageId} (${syncResult.pageTitle ?? env.title}) updated to revision ${syncResult.pageVersion ?? env.sopVersion + 1}`,
          changedBy: 'confluence-sop-trigger',
          sourceMode: 'CONFLUENCE_LINKED',
        },
        options?.repositoryOptions
      );
      updatedEnvelopeIds.push(env.envelopeId);
    }
  }

  if (updatedEnvelopeIds.length === 0) {
    return {
      skipped: true,
      reason: 'NO_SOP_LIMIT_CHANGE',
      pageId,
      updatedEnvelopeIds: [],
    };
  }

  return {
    skipped: false,
    pageId,
    updatedEnvelopeIds,
  };
}
