import api, { route, type APIResponse, type Route } from '@forge/api';
import { computeSemanticEventDigest } from '../engine/interlockEngine';
import { buildPresetBundle } from '../engine/seedScenario';
import { buildCrisisSeedDescriptionAdf } from './adfBuilder';
import { type TenantInstallationContext } from '../sql/migrationGuard';
import {
  fitPrimaryKey64,
  seedPresetInSql,
  type DashboardStateSnapshot,
  type RepositoryOptions,
} from '../sql/repository';
import type {
  EquipmentAsset,
  IndustryPresetId,
  WorkOrderInterlock,
} from '../sql/rowMappers';

const DEFAULT_SEED_TIMEOUT_MS = 12_000;

export interface UserScopedJiraSeederClient {
  requestJira(
    url: Route,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

export interface SeedCrisisParams {
  presetId?: IndustryPresetId;
  projectKey?: string | null;
  baseTimeUtc?: number;
}

export interface SeedCrisisResult {
  mode: 'JIRA_LIVE_CREATED' | 'VIRTUAL_SQL_FALLBACK';
  fallbackReason: string | null;
  projectKey: string | null;
  selectedIssueTypeId: string | null;
  seededIssueKeys: string[];
  dashboard: DashboardStateSnapshot;
}

export interface SafeIssueSeederOptions {
  jiraClient?: UserScopedJiraSeederClient;
  repositoryOptions?: RepositoryOptions;
  timeoutMs?: number;
}

function extractProjectKeyFromContext(
  explicitProjectKey: string | null | undefined,
  context?: TenantInstallationContext | null
): string | null {
  const direct = String(explicitProjectKey ?? '').trim().toUpperCase();
  if (direct.length > 0) {
    return direct;
  }
  const ext = context?.extension as Record<string, unknown> | undefined;
  const project = ext?.project as Record<string, unknown> | undefined;
  const ctxKey = String(project?.key ?? '').trim().toUpperCase();
  return ctxKey.length > 0 ? ctxKey : null;
}

function remapWorkOrdersAndAssets(
  workOrders: readonly WorkOrderInterlock[],
  assets: readonly EquipmentAsset[],
  targetKeys: readonly string[],
  isVirtual: boolean
): {
  workOrders: WorkOrderInterlock[];
  assets: EquipmentAsset[];
} {
  const keyMap = new Map<string, string>();
  for (let i = 0; i < workOrders.length; i++) {
    const oldKey = workOrders[i].issueKey;
    const newKey = targetKeys[i] ?? `DEMO-${101 + i}`;
    keyMap.set(oldKey, newKey);
  }

  const remappedAssets: EquipmentAsset[] = assets.map((asset) => ({
    ...asset,
    lotoHolderWo:
      asset.lotoHolderWo && keyMap.has(asset.lotoHolderWo)
        ? keyMap.get(asset.lotoHolderWo)!
        : asset.lotoHolderWo,
  }));

  const remappedWorkOrders: WorkOrderInterlock[] = workOrders.map((wo, idx) => {
    const issueKey = targetKeys[idx] ?? `DEMO-${101 + idx}`;
    const lastEventDigest = computeSemanticEventDigest(
      issueKey,
      'SEEDED',
      wo.boundSopVersion,
      wo.verdict
    );
    return {
      ...wo,
      workOrderId: fitPrimaryKey64(
        'WO-SEED-',
        `${wo.envelopeId}-${String(idx + 1).padStart(2, '0')}-${issueKey}`,
        64
      ),
      issueKey,
      isVirtual,
      lastEventDigest,
    };
  });

  return {
    workOrders: remappedWorkOrders,
    assets: remappedAssets,
  };
}

export function selectFirstNonSubtaskIssueTypeId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  const candidates = Array.isArray(rec.issueTypes)
    ? rec.issueTypes
    : Array.isArray(rec.values)
      ? rec.values
      : Array.isArray(rec.issuetypes)
        ? rec.issuetypes
        : [];

  const standardTypes: Array<{ id: string; name: string }> = [];
  const nonSubtaskFallbacks: Array<{ id: string; name: string }> = [];

  for (const item of candidates) {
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
    if (isSubtask || id.length === 0) {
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
      (t) => t.name.toLowerCase() === 'task'
    );
    return preferredTask?.id ?? standardTypes[0].id;
  }

  if (nonSubtaskFallbacks.length > 0) {
    const preferredFallbackTask = nonSubtaskFallbacks.find(
      (t) => t.name.toLowerCase() === 'task'
    );
    return preferredFallbackTask?.id ?? nonSubtaskFallbacks[0].id;
  }

  return null;
}

export async function seedCrisisWorkOrders(
  params?: SeedCrisisParams,
  context?: TenantInstallationContext | null,
  options?: SafeIssueSeederOptions
): Promise<SeedCrisisResult> {
  const presetId: IndustryPresetId = params?.presetId ?? 'SUBSTATION_22KV';
  const bundle = buildPresetBundle(presetId, params?.baseTimeUtc);
  const projectKey = extractProjectKeyFromContext(params?.projectKey, context);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SEED_TIMEOUT_MS;

  const buildVirtualFallback = async (
    fallbackReason: string
  ): Promise<SeedCrisisResult> => {
    const virtualKeys = bundle.workOrders.map((_, idx) => `DEMO-${101 + idx}`);
    const remapped = remapWorkOrdersAndAssets(
      bundle.workOrders,
      bundle.assets,
      virtualKeys,
      true
    );
    const dashboard = await seedPresetInSql(
      context,
      presetId,
      {
        workOrders: remapped.workOrders,
        assets: remapped.assets,
        baseTimeUtc: bundle.baseTimeUtc,
      },
      options?.repositoryOptions
    );

    return {
      mode: 'VIRTUAL_SQL_FALLBACK',
      fallbackReason,
      projectKey,
      selectedIssueTypeId: null,
      seededIssueKeys: virtualKeys,
      dashboard,
    };
  };

  if (!projectKey) {
    return buildVirtualFallback('MISSING_PROJECT_KEY');
  }

  const jiraClient: UserScopedJiraSeederClient =
    options?.jiraClient ?? api.asUser();

  let selectedIssueTypeId: string | null = null;
  try {
    const metaRes = await jiraClient.requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (!metaRes.ok || metaRes.status === 400 || metaRes.status === 403) {
      return buildVirtualFallback(`CREATEMETA_HTTP_${metaRes.status}`);
    }

    const metaJson = await metaRes.json();
    selectedIssueTypeId = selectFirstNonSubtaskIssueTypeId(metaJson);
    if (!selectedIssueTypeId) {
      return buildVirtualFallback('NO_NON_SUBTASK_ISSUETYPE');
    }
  } catch {
    return buildVirtualFallback('CREATEMETA_REQUEST_FAILED');
  }

  const creationPromises = bundle.workOrders.map(async (wo) => {
    const minimalPayload = {
      fields: {
        project: { key: projectKey },
        issuetype: { id: selectedIssueTypeId! },
        summary: wo.summary,
        description: buildCrisisSeedDescriptionAdf(wo, bundle.envelope),
      },
    };

    const createRes = await jiraClient.requestJira(
      route`/rest/api/3/issue`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(minimalPayload),
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (!createRes.ok) {
      throw new Error(`JIRA_CREATE_HTTP_${createRes.status}`);
    }
    const createdBody = (await createRes.json()) as Record<
      string,
      unknown
    > | null;
    const createdKey = String(createdBody?.key ?? '')
      .trim()
      .toUpperCase();
    if (!createdKey) {
      throw new Error('JIRA_CREATE_MISSING_KEY');
    }
    return createdKey;
  });

  const settled = await Promise.allSettled(creationPromises);
  const createdKeys: string[] = [];
  for (const outcome of settled) {
    if (outcome.status !== 'fulfilled') {
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : 'PARALLEL_ISSUE_CREATE_FAILED';
      return buildVirtualFallback(reason);
    }
    createdKeys.push(outcome.value);
  }

  const remapped = remapWorkOrdersAndAssets(
    bundle.workOrders,
    bundle.assets,
    createdKeys,
    false
  );

  const dashboard = await seedPresetInSql(
    context,
    presetId,
    {
      workOrders: remapped.workOrders,
      assets: remapped.assets,
      baseTimeUtc: bundle.baseTimeUtc,
    },
    options?.repositoryOptions
  );

  return {
    mode: 'JIRA_LIVE_CREATED',
    fallbackReason: null,
    projectKey,
    selectedIssueTypeId,
    seededIssueKeys: createdKeys,
    dashboard,
  };
}
