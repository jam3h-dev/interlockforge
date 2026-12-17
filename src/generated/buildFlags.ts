import api, { route, type APIResponse } from '@forge/api';

export const CONFLUENCE_SYNC_ENABLED = true;

export type ConfluenceStorageResponse = Pick<APIResponse, 'ok' | 'status' | 'json'>;

export interface ConfluencePageStorageClient {
  requestConfluence(
    url: ReturnType<typeof route>,
    init?: { method?: string; headers?: Record<string, string>; body?: string }
  ): Promise<ConfluenceStorageResponse>;
}

export async function fetchConfluenceStorageFromForge(
  encodedPageId: string,
  modeOrClient: 'user' | 'app' | ConfluencePageStorageClient | null = 'user',
  injectedClient?: ConfluencePageStorageClient | null
): Promise<ConfluenceStorageResponse> {
  const targetRoute = route`/wiki/api/v2/pages/${encodedPageId}?body-format=storage`;
  const reqInit = { method: 'GET', headers: { Accept: 'application/json' } };
  const directClient =
    typeof modeOrClient === 'object' && modeOrClient !== null
      ? modeOrClient
      : (injectedClient ?? null);
  if (directClient) {
    return directClient.requestConfluence(targetRoute, reqInit);
  }
  if (modeOrClient === 'app') {
    return api.asApp().requestConfluence(targetRoute, reqInit);
  }
  try {
    const userRes = await api.asUser().requestConfluence(targetRoute, reqInit);
    if (userRes.status === 401 || userRes.status === 403) {
      return await api.asApp().requestConfluence(targetRoute, reqInit);
    }
    return userRes;
  } catch {
    return await api.asApp().requestConfluence(targetRoute, reqInit);
  }
}

export function fetchConfluencePageStorage(
  client: ConfluencePageStorageClient | null | undefined,
  encodedPageId: string
): Promise<ConfluenceStorageResponse> {
  return fetchConfluenceStorageFromForge(encodedPageId, client ?? 'user');
}
