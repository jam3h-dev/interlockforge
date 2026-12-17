import api, { route, type APIResponse, type Route } from '@forge/api';
import {
  detectPromptInjection,
  evaluateWorkOrderInterlock,
  extractPlainTextFromAdf,
} from '../engine/interlockEngine';
import {
  extractNonGuardJiraCommentText,
  mergeAndBoundUntrustedSegments,
} from '../jira/adfBuilder';
import { type TenantInstallationContext } from '../sql/migrationGuard';
import {
  getWorkOrderBundleByIssueKeyFromSql,
  type RepositoryOptions,
} from '../sql/repository';
import { isReservedSyntheticSeedKey } from '../sql/rowMappers';

const VALIDATOR_AUDIT_SUFFIX = ' [Audit: untrusted override directive ignored]';
const MAX_VALIDATOR_ERROR_LEN = 240;

export interface AppScopedJiraClient {
  requestJira(
    url: Route,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

export interface WorkflowValidationResponse {
  result: boolean;
  errorMessage?: string;
}

export interface WorkflowValidatorOptions {
  appJiraClient?: AppScopedJiraClient;
  repositoryOptions?: RepositoryOptions;
  evaluationTimeUtc?: number;
}

function extractIssueKeyFromValidatorEvent(event: unknown): string {
  if (!event || typeof event !== 'object') {
    return '';
  }
  const rec = event as Record<string, unknown>;
  const issue = rec.issue as Record<string, unknown> | undefined;
  if (typeof issue?.key === 'string') {
    return issue.key.trim().toUpperCase();
  }
  if (typeof rec.issueKey === 'string') {
    return rec.issueKey.trim().toUpperCase();
  }
  return '';
}

export async function validateWorkflowTransition(
  event: unknown,
  context?: TenantInstallationContext | null,
  options?: WorkflowValidatorOptions
): Promise<WorkflowValidationResponse> {
  const issueKey = extractIssueKeyFromValidatorEvent(event);
  if (!issueKey) {
    return { result: true };
  }

  const bundle = await getWorkOrderBundleByIssueKeyFromSql(
    context,
    issueKey,
    options?.repositoryOptions
  );

  if (!bundle) {
    return { result: true };
  }

  let liveSummary = bundle.workOrder.summary;
  const eventRec =
    event && typeof event === 'object'
      ? (event as Record<string, unknown>)
      : undefined;
  const eventIssueRec =
    eventRec?.issue && typeof eventRec.issue === 'object'
      ? (eventRec.issue as Record<string, unknown>)
      : undefined;
  const eventFieldsRec =
    eventIssueRec?.fields && typeof eventIssueRec.fields === 'object'
      ? (eventIssueRec.fields as Record<string, unknown>)
      : undefined;

  if (
    typeof eventFieldsRec?.summary === 'string' &&
    eventFieldsRec.summary.trim().length > 0
  ) {
    liveSummary = eventFieldsRec.summary.trim();
  }

  const untrustedSegments: string[] = [
    bundle.workOrder.untrustedNotes,
    extractPlainTextFromAdf(eventFieldsRec?.description),
    extractNonGuardJiraCommentText(eventFieldsRec?.comment),
    extractNonGuardJiraCommentText(eventRec?.comment),
  ];

  const isVirtualKey =
    Boolean(bundle.workOrder.isVirtual) ||
    isReservedSyntheticSeedKey(issueKey) ||
    !/^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(issueKey);

  if (!isVirtualKey) {
    try {
      const appClient: AppScopedJiraClient =
        options?.appJiraClient ?? api.asApp();
      const res = await appClient.requestJira(
        route`/rest/api/3/issue/${issueKey}?fields=summary,description,comment`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }
      );
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown> | null;
        const fields = body?.fields as Record<string, unknown> | undefined;
        if (typeof fields?.summary === 'string' && fields.summary.trim()) {
          liveSummary = fields.summary.trim();
        }
        untrustedSegments.push(
          extractPlainTextFromAdf(fields?.description),
          extractNonGuardJiraCommentText(fields?.comment)
        );
      }
    } catch {
      // Continue deterministic Forge SQL evaluation when Jira REST lookup fails.
    }
  }

  const mergedUntrustedNotes =
    mergeAndBoundUntrustedSegments(untrustedSegments);

  const injectionScan = detectPromptInjection(
    liveSummary,
    mergedUntrustedNotes
  );

  const evaluation = evaluateWorkOrderInterlock({
    workOrder: {
      ...bundle.workOrder,
      summary: liveSummary,
      untrustedNotes: mergedUntrustedNotes,
    },
    envelope: bundle.envelope,
    assets: bundle.assets,
    peerWorkOrders: bundle.peerWorkOrders,
    evaluationTimeUtc: options?.evaluationTimeUtc,
  });

  const promptInjectionDetected =
    injectionScan.detected || evaluation.promptInjectionDetected;

  if (evaluation.verdict !== 'CLEAR_TO_ENERGIZE' || promptInjectionDetected) {
    const primaryMessages =
      evaluation.violations.length > 0
        ? evaluation.violations.map((v) => `${v.code}: ${v.message}`).join(' | ')
        : evaluation.reasons.length > 0
          ? evaluation.reasons.join(', ')
          : injectionScan.auditNote ??
            evaluation.promptInjectionAuditNote ??
            'Blocked untrusted override directive.';

    const verdictLabel =
      evaluation.verdict !== 'CLEAR_TO_ENERGIZE'
        ? evaluation.verdict
        : 'PROMPT_INJECTION_BLOCKED';

    const baseMessage = `[InterlockForge ${verdictLabel}] Transition blocked for ${issueKey} under ${bundle.envelope.siteCode} SOP v${bundle.envelope.sopVersion}: ${primaryMessages}`;

    let errorMessage = baseMessage;
    if (promptInjectionDetected) {
      if (
        baseMessage.length + VALIDATOR_AUDIT_SUFFIX.length <=
        MAX_VALIDATOR_ERROR_LEN
      ) {
        errorMessage = `${baseMessage}${VALIDATOR_AUDIT_SUFFIX}`;
      } else {
        const maxPrefixLen =
          MAX_VALIDATOR_ERROR_LEN - VALIDATOR_AUDIT_SUFFIX.length - 3;
        errorMessage = `${baseMessage.slice(0, maxPrefixLen).trimEnd()}...${VALIDATOR_AUDIT_SUFFIX}`;
      }
    }

    return {
      result: false,
      errorMessage,
    };
  }

  return { result: true };
}
