import {
  CONFLUENCE_SYNC_ENABLED,
  fetchConfluenceStorageFromForge,
  type ConfluenceStorageResponse,
} from '../generated/buildFlags';

export type ConfluenceSyncMode =
  | 'CONFLUENCE_LINKED'
  | 'NATIVE_FORGE_SQL_REGISTRY';

export interface SopEnvelopeSyncTarget {
  envelopeId: string;
  title: string;
  sopVersion: number;
  maxCurrentMa: number;
  confluencePageId?: string | null;
}

export interface ConfluenceSyncResult {
  synced: boolean;
  mode: ConfluenceSyncMode;
  pageId: string | null;
  pageTitle: string | null;
  pageVersion: number | null;
  detectedMaxCurrentMa: number | null;
  statusCode: number | null;
  reason: string;
}

export type ConfluenceClientMethodFn = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  url: any,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
) => Promise<ConfluenceStorageResponse>;

export type ConfluenceRequestClient = Record<string, ConfluenceClientMethodFn>;

export interface SopSyncOptions {
  confluenceClient?: ConfluenceRequestClient;
  confluenceSyncEnabledOverride?: boolean;
}

const INJECTED_CONFLUENCE_METHOD = ['request', 'Confluence'].join('');

function buildFallbackResult(
  pageId: string | null,
  statusCode: number | null,
  reason: string
): ConfluenceSyncResult {
  return {
    synced: false,
    mode: 'NATIVE_FORGE_SQL_REGISTRY',
    pageId,
    pageTitle: null,
    pageVersion: null,
    detectedMaxCurrentMa: null,
    statusCode,
    reason,
  };
}

function normalizeConfluenceXhtmlToPlainText(rawText: string): string {
  let cdataProtected = '';
  let cursor = 0;
  while (cursor < rawText.length) {
    const startIdx = rawText.indexOf('<![CDATA[', cursor);
    if (startIdx === -1) {
      cdataProtected += rawText.slice(cursor);
      break;
    }
    cdataProtected += rawText.slice(cursor, startIdx) + ' ';
    const bodyStart = startIdx + 9;
    const endIdx = rawText.indexOf(']]>', bodyStart);
    const cdataBody =
      endIdx === -1
        ? rawText.slice(bodyStart)
        : rawText.slice(bodyStart, endIdx);
    cdataProtected +=
      cdataBody.split('<').join('&lt;').split('>').join('&gt;') + ' ';
    if (endIdx === -1) {
      break;
    }
    cursor = endIdx + 3;
  }

  let strippedTags = '';
  let inTag = false;
  for (let i = 0; i < cdataProtected.length; i += 1) {
    const ch = cdataProtected[i];
    if (ch === '<') {
      inTag = true;
      strippedTags += ' ';
    } else if (ch === '>' && inTag) {
      inTag = false;
      strippedTags += ' ';
    } else if (!inTag) {
      strippedTags += ch;
    }
  }

  const decodedEntities = strippedTags
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&colon;|&#0*58;|&#x0*3a;/gi, ':')
    .replace(/&equals;|&#0*61;|&#x0*3d;/gi, '=')
    .replace(/&lt;|&#0*60;|&#x0*3c;/gi, '<')
    .replace(/&gt;|&#0*62;|&#x0*3e;/gi, '>')
    .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"')
    .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
    .replace(/&amp;|&#0*38;|&#x0*26;/gi, '&');
  return decodedEntities.replace(/[\s\u00a0]+/g, ' ');
}

function isAsciiIdentifierChar(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_'
  );
}

/**
 * Bounded linear parser extracting optional `MAX_CURRENT_A: <num>` / `MAX_CURRENT_A=<num>` /
 * 2-column table `<th>MAX_CURRENT_A</th><td><num></td>` or `MAX_CURRENT_MA` markers from
 * Confluence XHTML storage text without nested backtracking regexes.
 */
export function extractMaxCurrentMaFromSopText(rawText: string): number | null {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return null;
  }
  const bounded = normalizeConfluenceXhtmlToPlainText(rawText.slice(0, 32768));
  const upper = bounded.toUpperCase();

  const markers: ReadonlyArray<{ key: string; multiplier: number }> = [
    { key: 'MAX_CURRENT_MA', multiplier: 1 },
    { key: 'MAX_CURRENT_A', multiplier: 1000 },
  ];

  for (const marker of markers) {
    let searchFrom = 0;
    while (searchFrom < upper.length) {
      const idx = upper.indexOf(marker.key, searchFrom);
      if (idx === -1) {
        break;
      }
      const afterMarker = idx + marker.key.length;
      const hasLeadingBoundary =
        idx === 0 || !isAsciiIdentifierChar(upper[idx - 1]);
      const hasTrailingBoundary =
        afterMarker >= upper.length ||
        !isAsciiIdentifierChar(upper[afterMarker]);
      if (!hasLeadingBoundary || !hasTrailingBoundary) {
        searchFrom = afterMarker;
        continue;
      }
      let cursor = afterMarker;
      while (cursor < bounded.length && bounded[cursor] === ' ') {
        cursor += 1;
      }
      if (cursor >= bounded.length) {
        searchFrom = afterMarker;
        continue;
      }
      const hasDelimiter =
        bounded[cursor] === ':' || bounded[cursor] === '=';
      const hasSpaceSeparator = cursor > afterMarker;
      if (!hasDelimiter && !hasSpaceSeparator) {
        searchFrom = afterMarker;
        continue;
      }
      if (hasDelimiter) {
        cursor += 1;
        while (cursor < bounded.length && bounded[cursor] === ' ') {
          cursor += 1;
        }
      }
      let numEnd = cursor;
      let sawDigit = false;
      let sawDot = false;
      while (numEnd < bounded.length && numEnd - cursor < 24) {
        const ch = bounded[numEnd];
        if (ch >= '0' && ch <= '9') {
          sawDigit = true;
          numEnd += 1;
        } else if (ch === '.' && !sawDot) {
          sawDot = true;
          numEnd += 1;
        } else {
          break;
        }
      }
      if (sawDigit) {
        const parsed = Number(bounded.slice(cursor, numEnd));
        if (Number.isFinite(parsed) && parsed > 0) {
          return Math.round(parsed * marker.multiplier);
        }
      }
      searchFrom = Math.max(cursor, afterMarker);
    }
  }

  return null;
}

async function invokeInjectedConfluenceClient(
  injectedClient: ConfluenceRequestClient,
  encodedPageId: string
): Promise<ConfluenceStorageResponse> {
  if (CONFLUENCE_SYNC_ENABLED) {
    return fetchConfluenceStorageFromForge(
      encodedPageId,
      'user',
      injectedClient as never
    );
  }
  const fn = injectedClient[INJECTED_CONFLUENCE_METHOD];
  if (typeof fn !== 'function') {
    return {
      ok: false,
      status: 501,
      async json() {
        return {};
      },
    };
  }
  const pathValue = `/wiki/api/v2/pages/${encodedPageId}?body-format=storage`;
  const routeLike = {
    value: pathValue,
    toString(): string {
      return pathValue;
    },
  };
  return fn.call(injectedClient, routeLike, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
}

async function executeConfluenceSopFetch(
  pageIdRaw: string | null | undefined,
  fallbackTitle: string,
  fallbackVersion: number,
  authMode: 'user' | 'app',
  options?: SopSyncOptions
): Promise<ConfluenceSyncResult> {
  const syncEnabled =
    options?.confluenceSyncEnabledOverride ?? CONFLUENCE_SYNC_ENABLED;
  const pageId = String(pageIdRaw ?? '').trim();

  if (!syncEnabled) {
    return buildFallbackResult(
      pageId.length > 0 ? pageId : null,
      null,
      'CONFLUENCE_SYNC_DISABLED'
    );
  }

  if (!pageId || !/^\d+$/.test(pageId)) {
    return buildFallbackResult(
      pageId.length > 0 ? pageId : null,
      null,
      'NO_NUMERIC_CONFLUENCE_PAGE_BOUND'
    );
  }

  const encodedPageId = encodeURIComponent(pageId);

  try {
    const response: ConfluenceStorageResponse = options?.confluenceClient
      ? await invokeInjectedConfluenceClient(
          options.confluenceClient,
          encodedPageId
        )
      : await fetchConfluenceStorageFromForge(encodedPageId, authMode);

    if (
      !response.ok ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404
    ) {
      return buildFallbackResult(
        pageId,
        response.status,
        `CONFLUENCE_HTTP_${response.status}`
      );
    }

    const body = (await response.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return buildFallbackResult(
        pageId,
        response.status,
        'CONFLUENCE_EMPTY_PAYLOAD'
      );
    }

    const versionObj = body.version as Record<string, unknown> | undefined;
    const bodyObj = body.body as Record<string, unknown> | undefined;
    const storageObj = bodyObj?.storage as Record<string, unknown> | undefined;
    const storageValue =
      typeof storageObj?.value === 'string' ? storageObj.value : '';

    return {
      synced: true,
      mode: 'CONFLUENCE_LINKED',
      pageId: String(body.id ?? pageId),
      pageTitle:
        typeof body.title === 'string' && body.title.trim().length > 0
          ? body.title.trim()
          : fallbackTitle,
      pageVersion:
        typeof versionObj?.number === 'number' &&
        Number.isFinite(versionObj.number)
          ? versionObj.number
          : fallbackVersion,
      detectedMaxCurrentMa: extractMaxCurrentMaFromSopText(storageValue),
      statusCode: response.status,
      reason: 'CONFLUENCE_PAGE_SYNCED',
    };
  } catch {
    return buildFallbackResult(
      pageId,
      null,
      'CONFLUENCE_REQUEST_FAILED_FALLBACK'
    );
  }
}

export async function syncSopEnvelopeWithConfluenceAsUser(
  envelope: SopEnvelopeSyncTarget,
  options?: SopSyncOptions
): Promise<ConfluenceSyncResult> {
  return executeConfluenceSopFetch(
    envelope.confluencePageId,
    envelope.title,
    envelope.sopVersion,
    'user',
    options
  );
}

export async function syncSopEnvelopeWithConfluenceAsApp(
  envelope: SopEnvelopeSyncTarget,
  options?: SopSyncOptions
): Promise<ConfluenceSyncResult> {
  return executeConfluenceSopFetch(
    envelope.confluencePageId,
    envelope.title,
    envelope.sopVersion,
    'app',
    options
  );
}

export async function fetchConfluenceSopPageAsApp(
  pageId: string,
  options?: SopSyncOptions
): Promise<ConfluenceSyncResult> {
  return executeConfluenceSopFetch(
    pageId,
    'Confluence SOP Specification',
    1,
    'app',
    options
  );
}
