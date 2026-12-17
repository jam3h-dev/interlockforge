import api, { route, type APIResponse, type Route } from '@forge/api';
import { isReservedSyntheticSeedKey } from '../sql/rowMappers';

export const CURATED_WORK_ITEM_HIERARCHY_OPERATION_NAME =
  'ilock_getWorkItemHierarchy';

export const CURATED_WORK_ITEM_HIERARCHY_QUERY = `
query ilock_getWorkItemHierarchy($workItemAri: ID!) {
  jiraWorkItemHierarchy(id: $workItemAri, kinds: [BLOCKS, BLOCKED_BY, LINKED, PARENT, CHILD], first: 20) {
    edges {
      node {
        __typename
        ... on JiraWorkItem {
          id
          title
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`.trim();

export const CURATED_USER_ASSIGNED_WORK_OPERATION_NAME =
  'ilock_getAssignedWorkItems';

export const CURATED_USER_ASSIGNED_WORK_QUERY = `
query ilock_getAssignedWorkItems($userId: ID!) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: 20) {
    edges {
      node {
        __typename
        ... on JiraWorkItem {
          id
          title
          status {
            name
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`.trim();

export const CURATED_USER_TEAMS_OPERATION_NAME = 'ilock_getUserTeams';

export const CURATED_USER_TEAMS_QUERY = `
query ilock_getUserTeams($userId: ID!) {
  atlassianUserInTeams(userId: $userId, first: 5) {
    edges {
      node {
        __typename
        ... on AtlassianTeam {
          id
          displayName
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`.trim();

export const CURATED_ISSUE_OWNER_OPERATION_NAME =
  CURATED_WORK_ITEM_HIERARCHY_OPERATION_NAME;
export const CURATED_ISSUE_OWNER_QUERY = CURATED_WORK_ITEM_HIERARCHY_QUERY;

export interface IssueOwnerGraphInput {
  issueKey: string;
  issueAri?: string | null;
  cloudId?: string | null;
  accountId?: string | null;
  fallbackOwnerTeamAri: string;
  fallbackLinkedIssueKeys?: string[];
}

export interface IssueOwnerContextResult {
  issueKey: string;
  ownerTeamAri: string;
  linkedIssueKeys: string[];
  source: 'TEAMWORK_GRAPH' | 'FORGE_SQL_FALLBACK';
  fallbackReason: string | null;
  workItemAri?: string | null;
  userAri?: string | null;
}

export interface UserScopedTwgAndJiraClient {
  requestTeamworkGraph(
    query: string,
    variables?: Record<string, unknown>,
    operationName?: string
  ): Promise<
    Pick<APIResponse, 'ok' | 'status' | 'json'> | Record<string, unknown>
  >;
  requestJira?(
    url: Route,
    init?: { method?: string; headers?: Record<string, string> }
  ): Promise<Pick<APIResponse, 'ok' | 'status' | 'json'>>;
}

function extractJiraLinkedKeysFromRestPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const fields = (payload as Record<string, unknown>).fields as
    | Record<string, unknown>
    | undefined;
  const rawLinks = fields?.issuelinks;
  if (!Array.isArray(rawLinks)) {
    return [];
  }

  const keys: string[] = [];
  for (const entry of rawLinks.slice(0, 20)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const link = entry as Record<string, unknown>;
    const inward = link.inwardIssue as Record<string, unknown> | undefined;
    const outward = link.outwardIssue as Record<string, unknown> | undefined;
    const candidateKey =
      (typeof outward?.key === 'string' && outward.key.trim().toUpperCase()) ||
      (typeof inward?.key === 'string' && inward.key.trim().toUpperCase()) ||
      null;
    if (candidateKey && !keys.includes(candidateKey)) {
      keys.push(candidateKey);
    }
  }
  return keys;
}

function extractWorkItemLabelsFromConnection(connection: unknown): string[] {
  if (!connection || typeof connection !== 'object') {
    return [];
  }
  const edges = (connection as Record<string, unknown>).edges;
  if (!Array.isArray(edges)) {
    return [];
  }
  const items: string[] = [];
  for (const edge of edges.slice(0, 20)) {
    if (!edge || typeof edge !== 'object') {
      continue;
    }
    const node = (edge as Record<string, unknown>).node as
      | Record<string, unknown>
      | undefined;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const title = typeof node.title === 'string' ? node.title.trim() : '';
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    const keyMatch = title.match(/\b([A-Z][A-Z0-9_]{0,19}-\d{1,7})\b/);
    const candidate = keyMatch ? keyMatch[1] : title || id;
    if (candidate && !items.includes(candidate)) {
      items.push(candidate);
    }
  }
  return items;
}

function extractFirstTeamAriFromConnection(connection: unknown): string | null {
  if (!connection || typeof connection !== 'object') {
    return null;
  }
  const edges = (connection as Record<string, unknown>).edges;
  if (!Array.isArray(edges)) {
    return null;
  }
  for (const edge of edges.slice(0, 5)) {
    if (!edge || typeof edge !== 'object') {
      continue;
    }
    const node = (edge as Record<string, unknown>).node as
      | Record<string, unknown>
      | undefined;
    if (!node || typeof node !== 'object') {
      continue;
    }
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (id.length > 0) {
      return id;
    }
  }
  return null;
}

async function executeSingleCuratedQuery(
  client: UserScopedTwgAndJiraClient,
  query: string,
  variables: Record<string, unknown>,
  operationName: string
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: string }
> {
  try {
    const rawResponse = await client.requestTeamworkGraph(
      query,
      variables,
      operationName
    );

    let parsedBody: Record<string, unknown> | null = null;
    if (
      rawResponse &&
      typeof rawResponse === 'object' &&
      'json' in rawResponse &&
      typeof (rawResponse as Pick<APIResponse, 'json'>).json === 'function'
    ) {
      const apiRes = rawResponse as Pick<APIResponse, 'ok' | 'status' | 'json'>;
      if (!apiRes.ok) {
        return { ok: false, reason: `TWG_HTTP_${apiRes.status}` };
      }
      parsedBody = (await apiRes.json()) as Record<string, unknown> | null;
    } else if (rawResponse && typeof rawResponse === 'object') {
      parsedBody = rawResponse as Record<string, unknown>;
    }

    const errors = parsedBody?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      return { ok: false, reason: 'TWG_GRAPHQL_ERRORS_ON_200' };
    }

    const data = parsedBody?.data as Record<string, unknown> | null | undefined;
    if (!data || typeof data !== 'object') {
      return { ok: false, reason: 'TWG_EMPTY_DATA' };
    }

    return { ok: true, data };
  } catch {
    return { ok: false, reason: 'TWG_REQUEST_EXCEPTION' };
  }
}

/**
 * UI-Resolver-Only Teamwork Graph curated queries (`ilock_getWorkItemHierarchy`,
 * `ilock_getAssignedWorkItems`, and `ilock_getUserTeams`) with immediate Forge SQL + Jira Issue Links fallback.
 */
export async function queryIssueOwnerContextFromTwg(
  input: IssueOwnerGraphInput,
  options?: {
    client?: UserScopedTwgAndJiraClient;
    isVirtualIssue?: boolean;
  }
): Promise<IssueOwnerContextResult> {
  const normalizedKey = String(input.issueKey ?? '').trim().toUpperCase();
  const client: UserScopedTwgAndJiraClient = options?.client ?? api.asUser();
  const isVirtualIssue =
    options?.isVirtualIssue ??
    (isReservedSyntheticSeedKey(normalizedKey) ||
      !/^[A-Z][A-Z0-9_]{0,19}-\d+$/.test(normalizedKey));

  const mergedKeys: string[] = Array.isArray(input.fallbackLinkedIssueKeys)
    ? [...input.fallbackLinkedIssueKeys]
    : [];

  const cloudId = String(input.cloudId ?? '').trim();
  const rawAccountId = String(input.accountId ?? '').trim();
  const explicitIssueAri = String(input.issueAri ?? '').trim();

  let workItemAri: string | null = explicitIssueAri.startsWith(
    'ari:cloud:jira:'
  )
    ? explicitIssueAri
    : null;

  if (!isVirtualIssue && normalizedKey.length > 0 && client.requestJira) {
    try {
      const jiraRes = await client.requestJira(
        route`/rest/api/3/issue/${normalizedKey}?fields=issuelinks,summary`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        }
      );
      if (jiraRes.ok) {
        const jiraJson = (await jiraRes.json()) as Record<
          string,
          unknown
        > | null;
        for (const k of extractJiraLinkedKeysFromRestPayload(jiraJson)) {
          if (!mergedKeys.includes(k)) {
            mergedKeys.push(k);
          }
        }
        const numericId =
          jiraJson?.id !== undefined && jiraJson?.id !== null
            ? String(jiraJson.id).trim()
            : '';
        if (!workItemAri && cloudId.length > 0 && /^\d+$/.test(numericId)) {
          workItemAri = `ari:cloud:jira:${cloudId}:issue/${numericId}`;
        }
      }
    } catch {
      // Preserve deterministic Forge SQL fallback when Jira REST is unreachable.
    }
  }

  const userAri: string | null =
    rawAccountId.length > 0
      ? rawAccountId.startsWith('ari:')
        ? rawAccountId
        : `ari:cloud:identity::user/${rawAccountId}`
      : null;

  if (!workItemAri && !userAri) {
    return {
      issueKey: normalizedKey || 'UNBOUND',
      ownerTeamAri: input.fallbackOwnerTeamAri,
      linkedIssueKeys: mergedKeys.slice(0, 20),
      source: 'FORGE_SQL_FALLBACK',
      fallbackReason: 'MISSING_TWG_ARI_CONTEXT',
      workItemAri: null,
      userAri: null,
    };
  }

  let twgSucceeded = false;
  let lastFailureReason: string | null = null;
  let resolvedOwnerTeamAri = input.fallbackOwnerTeamAri;

  if (workItemAri) {
    const hierarchyOutcome = await executeSingleCuratedQuery(
      client,
      CURATED_WORK_ITEM_HIERARCHY_QUERY,
      { workItemAri },
      CURATED_WORK_ITEM_HIERARCHY_OPERATION_NAME
    );

    if (hierarchyOutcome.ok) {
      const hierarchyNode = hierarchyOutcome.data.jiraWorkItemHierarchy;
      if (hierarchyNode && typeof hierarchyNode === 'object') {
        twgSucceeded = true;
        for (const item of extractWorkItemLabelsFromConnection(hierarchyNode)) {
          if (!mergedKeys.includes(item)) {
            mergedKeys.push(item);
          }
        }
      } else {
        lastFailureReason = 'TWG_HIERARCHY_NODE_EMPTY';
      }
    } else {
      lastFailureReason = hierarchyOutcome.reason;
    }
  }

  if (userAri) {
    const assignedOutcome = await executeSingleCuratedQuery(
      client,
      CURATED_USER_ASSIGNED_WORK_QUERY,
      { userId: userAri },
      CURATED_USER_ASSIGNED_WORK_OPERATION_NAME
    );

    if (assignedOutcome.ok) {
      const assignedNode =
        assignedOutcome.data.atlassianUserAssignedJiraWorkItems;
      if (assignedNode && typeof assignedNode === 'object') {
        twgSucceeded = true;
        for (const item of extractWorkItemLabelsFromConnection(assignedNode)) {
          if (!mergedKeys.includes(item)) {
            mergedKeys.push(item);
          }
        }
      } else if (!lastFailureReason) {
        lastFailureReason = 'TWG_ASSIGNED_WORK_NODE_EMPTY';
      }
    } else if (!lastFailureReason) {
      lastFailureReason = assignedOutcome.reason;
    }

    const teamsOutcome = await executeSingleCuratedQuery(
      client,
      CURATED_USER_TEAMS_QUERY,
      { userId: userAri },
      CURATED_USER_TEAMS_OPERATION_NAME
    );

    if (teamsOutcome.ok) {
      const teamsNode = teamsOutcome.data.atlassianUserInTeams;
      const teamAri = extractFirstTeamAriFromConnection(teamsNode);
      if (teamAri) {
        resolvedOwnerTeamAri = teamAri;
        twgSucceeded = true;
      } else if (!lastFailureReason) {
        lastFailureReason = 'TWG_USER_TEAMS_EMPTY';
      }
    } else if (!lastFailureReason) {
      lastFailureReason = teamsOutcome.reason;
    }
  }

  if (twgSucceeded) {
    return {
      issueKey: normalizedKey || 'UNBOUND',
      ownerTeamAri: resolvedOwnerTeamAri,
      linkedIssueKeys: mergedKeys.slice(0, 20),
      source: 'TEAMWORK_GRAPH',
      fallbackReason: null,
      workItemAri,
      userAri,
    };
  }

  return {
    issueKey: normalizedKey || 'UNBOUND',
    ownerTeamAri: resolvedOwnerTeamAri,
    linkedIssueKeys: mergedKeys.slice(0, 20),
    source: 'FORGE_SQL_FALLBACK',
    fallbackReason: lastFailureReason ?? 'TWG_UNAVAILABLE',
    workItemAri,
    userAri,
  };
}
