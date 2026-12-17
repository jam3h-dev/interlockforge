import { graph, types } from '@forge/teamwork-graph';
import { type TenantInstallationContext } from '../sql/migrationGuard';
import { listEquipmentAndEnvelopesForTwgFromSql, type RepositoryOptions } from '../sql/repository';
import { type EquipmentAsset, type SopEnvelope } from '../sql/rowMappers';

export const DEFAULT_TWG_INGESTION_TASK_ID =
  '4b04e000-2026-4000-8000-000000000001';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_TWG_BULK_OBJECTS = 100;

export const DEFAULT_FORGE_PLATFORM_DOCS_URL =
  'https://developer.atlassian.com/platform/forge';

function normalizeTenantAtlassianOrigin(candidate: unknown): string | null {
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  if (!trimmed || /[\[\]\s]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/i.test(
        parsed.hostname
      )
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

export interface TwgClientAdapter {
  scheduleOrUpdateTask(
    request: types.TaskScheduleRequest
  ): Promise<types.TaskScheduleResponse>;
  setObjects(
    request: types.SetObjectsRequest
  ): Promise<types.BulkObjectResponse>;
  updateTaskStatus(
    request: types.TaskStatusUpdateRequest
  ): Promise<types.TaskStatusUpdateResponse>;
}

export interface TwgConnectionChangeResult {
  ok: boolean;
  action: string;
  connectionId: string;
  taskId: string | null;
  status: string;
  error?: string;
}

export interface TwgIngestionTaskResult {
  ok: boolean;
  connectionId: string;
  taskId: string;
  taskType: types.ForgeTaskType;
  ingestedCount: number;
  status: string;
  error: string | null;
}

function normalizeUuidTaskId(candidate: unknown): string {
  const raw = String(candidate ?? '').trim();
  return UUID_PATTERN.test(raw) ? raw : DEFAULT_TWG_INGESTION_TASK_ID;
}

function sanitizeNonPersonalOtLabel(raw: string): string {
  // Strip any accidental email-like tokens to enforce zero PII in Teamwork Graph objects.
  return raw.replace(/\S+@\S+\.\S+/g, '[OT-TEAM-REDACTED]').trim();
}

function toIsoUtc(epochMs: number): string {
  const safeMs =
    Number.isFinite(epochMs) && epochMs > 0 ? epochMs : 1797400000000;
  return new Date(safeMs).toISOString();
}

export function buildZeroPiiTwgDocuments(
  envelopes: readonly SopEnvelope[],
  assets: readonly EquipmentAsset[],
  siteUrl?: string | null
): types.DocumentObject[] {
  const documents: types.DocumentObject[] = [];
  const tenantOrigin = normalizeTenantAtlassianOrigin(siteUrl);
  const resolvedDocumentUrl = tenantOrigin
    ? `${tenantOrigin}/jira`
    : DEFAULT_FORGE_PLATFORM_DOCS_URL;

  for (const env of envelopes) {
    const isoTime = toIsoUtc(env.updatedAtUtc);
    const safeTitle = sanitizeNonPersonalOtLabel(env.title);
    const safeSite = sanitizeNonPersonalOtLabel(env.siteCode);
    const envelopeSummary = [
      `ENVELOPE_ID=${env.envelopeId}`,
      `SITE_CODE=${safeSite}`,
      `PRESET=${env.industryPreset}`,
      `SOP_VERSION=v${env.sopVersion}`,
      `MAX_CURRENT_MA=${env.maxCurrentMa}`,
      `VOLTAGE_WINDOW_MV=${env.minVoltageMv}..${env.maxVoltageMv}`,
      `TEMP_WINDOW_CENTI_C=${env.minTempCentiC}..${env.maxTempCentiC}`,
      `SENSOR_TOLERANCE_PCT=${env.sensorTolerancePct}`,
      `COOLDOWN_MS=${env.cooldownMs}`,
      `REQUIRED_ISOLATIONS=${env.requiredIsolations.join(',') || 'NONE'}`,
    ].join(' | ');

    documents.push({
      schemaVersion: '1.0',
      id: `ilock-envelope-${env.envelopeId}`,
      updateSequenceNumber: Math.max(1, Math.trunc(env.updatedAtUtc)),
      displayName: `[OT-SOP v${env.sopVersion}] ${safeSite} — ${safeTitle}`,
      description: `Non-personal OT/SCADA operating envelope specification for ${safeSite}`,
      url: resolvedDocumentUrl,
      createdAt: isoTime,
      lastUpdatedAt: isoTime,
      permissions: {
        accessControls: [
          {
            principals: [{ type: 'ATLASSIAN_WORKSPACE' }],
          },
        ],
      },
      'atlassian:document': {
        type: {
          category: 'DOCUMENT',
          mimeType: 'application/json',
        },
        content: {
          mimeType: 'text/plain',
          text: envelopeSummary,
        },
        labels: [
          'interlockforge',
          'ot-scada-envelope',
          `site-${safeSite.toLowerCase()}`,
          `sop-v${env.sopVersion}`,
        ],
      },
    });
  }

  for (const asset of assets) {
    const isoTime = toIsoUtc(asset.updatedAtUtc);
    const safeName = sanitizeNonPersonalOtLabel(asset.assetName);
    const safeCert = sanitizeNonPersonalOtLabel(asset.calibrationCertId);
    const assetTelemetry = [
      `ASSET_ID=${asset.assetId}`,
      `ENVELOPE_ID=${asset.envelopeId}`,
      `ASSET_ROLE=${asset.assetRole}`,
      `IS_ISOLATED=${asset.isIsolated}`,
      `LOTO_LOCK_ACTIVE=${asset.lotoLockActive}`,
      `CALIBRATION_CERT_ID=${safeCert}`,
      `CALIBRATION_EXPIRES_UTC=${asset.calibrationExpiresAtUtc}`,
    ].join(' | ');

    documents.push({
      schemaVersion: '1.0',
      id: `ilock-asset-${asset.assetId}`,
      updateSequenceNumber: Math.max(1, Math.trunc(asset.updatedAtUtc)),
      displayName: `[OT-ASSET ${asset.assetId}] ${safeName} (${asset.assetRole})`,
      description: `Industrial switchgear/equipment calibration certificate ${safeCert}`,
      url: resolvedDocumentUrl,
      createdAt: isoTime,
      lastUpdatedAt: isoTime,
      permissions: {
        accessControls: [
          {
            principals: [{ type: 'ATLASSIAN_WORKSPACE' }],
          },
        ],
      },
      'atlassian:document': {
        type: {
          category: 'DOCUMENT',
          mimeType: 'application/json',
        },
        content: {
          mimeType: 'text/plain',
          text: assetTelemetry,
        },
        labels: [
          'interlockforge',
          'ot-scada-asset',
          `role-${asset.assetRole.toLowerCase()}`,
          `cal-${safeCert.toLowerCase()}`,
        ],
      },
    });
  }

  return documents;
}

export function buildOtScadaTwgDocuments(
  envelopes: readonly SopEnvelope[],
  assets: readonly EquipmentAsset[],
  siteUrl?: string | null
): types.DocumentObject[] {
  return buildZeroPiiTwgDocuments(envelopes, assets, siteUrl);
}

function unwrapEventPayload(event: unknown): Record<string, unknown> {
  if (!event || typeof event !== 'object') {
    return {};
  }
  const rec = event as Record<string, unknown>;
  if (rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body)) {
    return rec.body as Record<string, unknown>;
  }
  return rec;
}

export async function onTwgConnectionChange(
  event: unknown,
  _context?: TenantInstallationContext | null,
  options?: {
    twgClient?: TwgClientAdapter;
    taskId?: string;
  }
): Promise<TwgConnectionChangeResult> {
  const payload = unwrapEventPayload(event);
  const action = String(payload.action ?? 'CREATED').trim().toUpperCase();
  const connectionId =
    String(payload.connectionId ?? 'ilock-ot-connection').trim() ||
    'ilock-ot-connection';

  if (action === 'DELETED') {
    return {
      ok: true,
      action,
      connectionId,
      taskId: null,
      status: 'CLEANED',
    };
  }

  const taskId = normalizeUuidTaskId(options?.taskId ?? payload.taskId);
  const twgClient: TwgClientAdapter = options?.twgClient ?? graph;

  const res = await twgClient.scheduleOrUpdateTask({
    connectionId,
    scheduleInterval: {
      value: 15,
      timeUnit: 'minutes',
    },
    task: {
      taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
      taskId,
    },
  });

  if (res.error) {
    return {
      ok: false,
      action,
      connectionId,
      taskId,
      status: res.status || 'FAILED',
      error: res.error,
    };
  }

  return {
    ok: true,
    action,
    connectionId,
    taskId: res.taskId || taskId,
    status: res.status || 'ACCEPTED',
  };
}

function extractTenantSiteOriginFromCaller(
  event: unknown,
  context?: TenantInstallationContext | null,
  explicitSiteUrl?: string | null
): string | null {
  const payload = unwrapEventPayload(event);
  const eventRec =
    event && typeof event === 'object'
      ? (event as Record<string, unknown>)
      : null;
  const eventCtx =
    eventRec?.context && typeof eventRec.context === 'object'
      ? (eventRec.context as Record<string, unknown>)
      : null;
  const ctxRec =
    context && typeof context === 'object'
      ? (context as Record<string, unknown>)
      : null;
  const ctxExt =
    ctxRec?.extension && typeof ctxRec.extension === 'object'
      ? (ctxRec.extension as Record<string, unknown>)
      : null;

  const candidates: unknown[] = [
    explicitSiteUrl,
    payload.siteUrl,
    payload.baseUrl,
    payload.tenantUrl,
    eventRec?.siteUrl,
    eventCtx?.siteUrl,
    ctxRec?.siteUrl,
    ctxExt?.siteUrl,
    ctxRec?.baseUrl,
  ];

  for (const candidate of candidates) {
    const origin = normalizeTenantAtlassianOrigin(candidate);
    if (origin) {
      return origin;
    }
  }
  return null;
}

export async function runTwgIngestionTask(
  event: unknown,
  context?: TenantInstallationContext | null,
  options?: {
    twgClient?: TwgClientAdapter;
    repositoryOptions?: RepositoryOptions;
    siteUrl?: string | null;
    loadSnapshot?: () => Promise<{
      envelopes: SopEnvelope[];
      assets: EquipmentAsset[];
    }>;
  }
): Promise<TwgIngestionTaskResult> {
  const payload = unwrapEventPayload(event);
  const taskObj =
    payload.task && typeof payload.task === 'object'
      ? (payload.task as Record<string, unknown>)
      : {};

  const connectionId =
    String(payload.connectionId ?? 'ilock-ot-connection').trim() ||
    'ilock-ot-connection';
  const scanId =
    String(payload.scanId ?? 'scan-default-0001').trim() || 'scan-default-0001';
  const taskExecutionId =
    String(payload.taskExecutionId ?? 'exec-default-0001').trim() ||
    'exec-default-0001';
  const taskId = normalizeUuidTaskId(taskObj.taskId ?? payload.taskId);
  const twgClient: TwgClientAdapter = options?.twgClient ?? graph;
  const resolvedSiteOrigin = extractTenantSiteOriginFromCaller(
    event,
    context,
    options?.siteUrl
  );

  try {
    const snapshot = options?.loadSnapshot
      ? await options.loadSnapshot()
      : await listEquipmentAndEnvelopesForTwgFromSql(
          context,
          options?.repositoryOptions
        );

    const documents = buildZeroPiiTwgDocuments(
      snapshot.envelopes,
      snapshot.assets,
      resolvedSiteOrigin
    );

    for (
      let offset = 0;
      offset < documents.length;
      offset += MAX_TWG_BULK_OBJECTS
    ) {
      const chunk = documents.slice(offset, offset + MAX_TWG_BULK_OBJECTS);
      if (chunk.length === 0) {
        continue;
      }
      const setRes = await twgClient.setObjects({
        connectionId,
        objects: chunk,
      });
      const rejectedCount = setRes.results?.rejected?.length ?? 0;
      if (!setRes.success || setRes.error || rejectedCount > 0) {
        const errMessage =
          setRes.error ??
          `TWG setObjects rejected ${rejectedCount} document(s)`;
        await twgClient.updateTaskStatus({
          connectionId,
          scanId,
          taskExecutionId,
          status: 'failure',
          failureReason: 'RETRYABLE_ERROR',
          task: { taskId },
        });
        return {
          ok: false,
          connectionId,
          taskId,
          taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
          ingestedCount: offset,
          status: 'FAILED',
          error: errMessage,
        };
      }
    }

    const statusRes = await twgClient.updateTaskStatus({
      connectionId,
      scanId,
      taskExecutionId,
      status: 'success',
      task: { taskId },
    });

    if (statusRes.error) {
      return {
        ok: false,
        connectionId,
        taskId,
        taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
        ingestedCount: documents.length,
        status: statusRes.status || 'STATUS_UPDATE_ERROR',
        error: statusRes.error,
      };
    }

    return {
      ok: true,
      connectionId,
      taskId,
      taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
      ingestedCount: documents.length,
      status: statusRes.status || 'COMPLETED',
      error: null,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'TWG ingestion task exception';
    try {
      await twgClient.updateTaskStatus({
        connectionId,
        scanId,
        taskExecutionId,
        status: 'failure',
        failureReason: 'RETRYABLE_ERROR',
        task: { taskId },
      });
    } catch {
      // Preserve primary failure diagnostic.
    }
    return {
      ok: false,
      connectionId,
      taskId,
      taskType: types.FORGE_TASK_TYPES.ENTITY_INGESTION_FULL,
      ingestedCount: 0,
      status: 'FAILED',
      error: message,
    };
  }
}
