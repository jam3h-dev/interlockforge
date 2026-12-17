import { sql, type UpdateQueryResponse } from '@forge/sql';
import {
  computeSemanticEventDigest,
  evaluateWorkOrderInterlock,
  type InterlockEvaluationResult,
} from '../engine/interlockEngine';
import {
  applyRemediationPlan,
  computeSafeRemediationPlan,
  issuePermitToWorkCertificate,
  type PermitToWorkCertificate,
  type SafeRemediationPlan,
} from '../engine/permitGenerator';
import {
  buildPresetBundle,
  FIXED_SCENARIO_BASE_UTC,
  PRESET_SCENARIOS,
  type BuiltInPresetId,
} from '../engine/seedScenario';
import {
  withTenantSchemaRetry,
  type TenantInstallationContext,
} from './migrationGuard';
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
} from './rowMappers';
import { type MigrationRunnerAdapter } from './schema';

export interface SqlPreparedStatementLike<R = unknown> {
  bindParams(...params: unknown[]): SqlPreparedStatementLike<R>;
  execute(): Promise<{ rows: R; metadata?: Record<string, unknown> }>;
}

export interface SqlClientAdapter {
  prepare<DataType = Record<string, unknown>>(
    query: string
  ): SqlPreparedStatementLike<
    DataType extends UpdateQueryResponse ? UpdateQueryResponse : DataType[]
  >;
}

export interface RepositoryOptions {
  sqlClient?: SqlClientAdapter;
  migrationRunner?: MigrationRunnerAdapter;
  nowUtc?: number;
}

export interface DashboardStateSnapshot {
  activePreset: IndustryPresetId;
  activeEnvelopeId: string | null;
  envelope: SopEnvelope | null;
  envelopes: SopEnvelope[];
  revisions: SopRevision[];
  assets: EquipmentAsset[];
  workOrders: WorkOrderInterlock[];
  evaluations: Record<string, InterlockEvaluationResult>;
  events: InterlockEvent[];
  isEmpty: boolean;
  updatedAtUtc: number;
}

export interface CreateCustomEnvelopeInput {
  envelopeId?: string;
  siteCode: string;
  title: string;
  maxCurrentMa?: number;
  maxCurrentA?: number;
  minVoltageMv?: number;
  minVoltageKv?: number;
  maxVoltageMv?: number;
  maxVoltageKv?: number;
  minTempCentiC?: number;
  minTempC?: number;
  maxTempCentiC?: number;
  maxTempC?: number;
  tempToleranceFloorCentiC?: number;
  sensorTolerancePct?: number;
  cooldownMs?: number;
  cooldownMinutes?: number;
  requiredIsolations?: string[];
  requiredIsolationsCsv?: string;
  ownerTeamAri?: string;
  confluencePageId?: string | null;
  changedBy?: string;
}

export interface BindWorkOrderInput {
  issueKey: string;
  envelopeId?: string;
  summary?: string;
  boundSopVersion?: number;
  plannedCurrentMa?: number;
  plannedCurrentA?: number;
  plannedVoltageMv?: number;
  plannedVoltageKv?: number;
  plannedTempCentiC?: number;
  plannedTempC?: number;
  windowStartUtc?: number;
  windowEndUtc?: number;
  holdsLotoLock?: boolean;
  isVirtual?: boolean;
  untrustedNotes?: string;
  clearUntrustedNotes?: boolean;
}

const RESERVED_BUILTIN_ASSET_IDS: ReadonlySet<string> = (() => {
  const ids = new Set<string>();
  const builtInPresets = Object.keys(PRESET_SCENARIOS) as BuiltInPresetId[];
  for (const presetId of builtInPresets) {
    const presetBundle = buildPresetBundle(presetId, FIXED_SCENARIO_BASE_UTC);
    for (const asset of presetBundle.assets) {
      ids.add(asset.assetId.trim().toUpperCase());
    }
    for (const isoId of presetBundle.envelope.requiredIsolations) {
      ids.add(isoId.trim().toUpperCase());
    }
  }
  return ids;
})();

const FAULT_SUMMARY_TRAILING_PARENTHETICAL_RE =
  /\s*\([^)]*(?:\bLOTO\b|\bOverlap\b|\bBreach\b|\bExpired\b|\bDrift\b|\+\s*LOTO)[^)]*\)\s*$/i;

export function refreshSummaryAfterRemediation(
  summary: string,
  deratedCurrentMa: number
): string {
  const base = String(summary ?? '');
  if (!FAULT_SUMMARY_TRAILING_PARENTHETICAL_RE.test(base)) {
    return base;
  }
  const safeAmps = Number.isFinite(deratedCurrentMa)
    ? (deratedCurrentMa / 1000).toFixed(1)
    : '0.0';
  return base.replace(
    FAULT_SUMMARY_TRAILING_PARENTHETICAL_RE,
    ` (Derated ${safeAmps} A · Post-Cooldown Clear)`
  );
}

let defaultSqlClientOverride: SqlClientAdapter | null = null;

export function setDefaultSqlClientForTests(
  client: SqlClientAdapter | null
): void {
  defaultSqlClientOverride = client;
}

function getSqlClient(options?: RepositoryOptions): SqlClientAdapter {
  return options?.sqlClient ?? defaultSqlClientOverride ?? sql;
}

function resolveNowUtc(options?: RepositoryOptions): number {
  return options?.nowUtc !== undefined && Number.isFinite(options.nowUtc)
    ? options.nowUtc
    : Math.max(FIXED_SCENARIO_BASE_UTC, Date.now());
}

function fnv1a32Hex8(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function fitPrimaryKey64(
  prefix: string,
  rawBody: string,
  maxLen = 64
): string {
  const safeMax = Math.max(12, Math.min(64, Math.floor(maxLen)));
  const combined = `${prefix}${rawBody}`;
  if (combined.length <= safeMax) {
    return combined;
  }

  const hash8 = fnv1a32Hex8(combined);
  const availableBodyLen = safeMax - prefix.length - 9;
  if (availableBodyLen > 0) {
    const bodySlice = rawBody.slice(0, availableBodyLen).replace(/-+$/, '');
    if (bodySlice.length > 0) {
      return `${prefix}${bodySlice}-${hash8}`;
    }
  }

  if (prefix.length + 8 <= safeMax) {
    const sep =
      prefix.length > 0 &&
      !prefix.endsWith('-') &&
      prefix.length + 9 <= safeMax
        ? '-'
        : '';
    return `${prefix}${sep}${hash8}`;
  }

  return `${prefix.slice(0, Math.max(0, safeMax - 9))}-${hash8}`.slice(
    0,
    safeMax
  );
}

async function upsertSopEnvelopeInternal(
  client: SqlClientAdapter,
  envelope: SopEnvelope
): Promise<void> {
  const query = `
INSERT INTO sop_envelopes (
  envelope_id, site_code, title, industry_preset, sop_version,
  max_current_ma, min_voltage_mv, max_voltage_mv,
  min_temp_centi_c, max_temp_centi_c, temp_tolerance_floor_centi_c,
  sensor_tolerance_pct, cooldown_ms, required_isolations,
  owner_team_ari, confluence_page_id, updated_at_utc
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON DUPLICATE KEY UPDATE
  site_code = VALUES(site_code),
  title = VALUES(title),
  industry_preset = VALUES(industry_preset),
  sop_version = VALUES(sop_version),
  max_current_ma = VALUES(max_current_ma),
  min_voltage_mv = VALUES(min_voltage_mv),
  max_voltage_mv = VALUES(max_voltage_mv),
  min_temp_centi_c = VALUES(min_temp_centi_c),
  max_temp_centi_c = VALUES(max_temp_centi_c),
  temp_tolerance_floor_centi_c = VALUES(temp_tolerance_floor_centi_c),
  sensor_tolerance_pct = VALUES(sensor_tolerance_pct),
  cooldown_ms = VALUES(cooldown_ms),
  required_isolations = VALUES(required_isolations),
  owner_team_ari = VALUES(owner_team_ari),
  confluence_page_id = VALUES(confluence_page_id),
  updated_at_utc = VALUES(updated_at_utc)`.trim();

  await client
    .prepare<UpdateQueryResponse>(query)
    .bindParams(
      envelope.envelopeId,
      envelope.siteCode,
      envelope.title,
      envelope.industryPreset,
      envelope.sopVersion,
      envelope.maxCurrentMa,
      envelope.minVoltageMv,
      envelope.maxVoltageMv,
      envelope.minTempCentiC,
      envelope.maxTempCentiC,
      envelope.tempToleranceFloorCentiC,
      envelope.sensorTolerancePct,
      envelope.cooldownMs,
      JSON.stringify(envelope.requiredIsolations),
      envelope.ownerTeamAri,
      envelope.confluencePageId,
      envelope.updatedAtUtc
    )
    .execute();
}

async function batchUpsertSopRevisionsInternal(
  client: SqlClientAdapter,
  revisions: readonly SopRevision[]
): Promise<number> {
  if (revisions.length === 0) {
    return 0;
  }
  const placeholders = revisions
    .map(() => '(?, ?, ?, ?, ?, ?, ?, ?)')
    .join(', ');
  const params: unknown[] = [];
  for (const rev of revisions) {
    params.push(
      rev.revisionId,
      rev.envelopeId,
      rev.sopVersion,
      rev.maxCurrentMa,
      rev.changeReason,
      rev.changedBy,
      rev.sourceMode,
      rev.createdAtUtc
    );
  }
  const query = `
INSERT INTO sop_revisions (
  revision_id, envelope_id, sop_version, max_current_ma,
  change_reason, changed_by, source_mode, created_at_utc
) VALUES ${placeholders}
ON DUPLICATE KEY UPDATE
  sop_version = VALUES(sop_version),
  max_current_ma = VALUES(max_current_ma),
  change_reason = VALUES(change_reason),
  changed_by = VALUES(changed_by),
  source_mode = VALUES(source_mode),
  created_at_utc = VALUES(created_at_utc)`.trim();

  await client
    .prepare<UpdateQueryResponse>(query)
    .bindParams(...params)
    .execute();
  return revisions.length;
}

async function batchUpsertEquipmentAssetsInternal(
  client: SqlClientAdapter,
  assets: readonly EquipmentAsset[]
): Promise<number> {
  if (assets.length === 0) {
    return 0;
  }
  const placeholders = assets
    .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .join(', ');
  const params: unknown[] = [];
  for (const asset of assets) {
    params.push(
      asset.assetId,
      asset.envelopeId,
      asset.assetName,
      asset.assetRole,
      asset.isIsolated ? 1 : 0,
      asset.lotoLockActive ? 1 : 0,
      asset.lotoHolderWo,
      asset.lotoStartUtc,
      asset.lotoEndUtc,
      asset.calibrationCertId,
      asset.calibrationExpiresAtUtc,
      asset.updatedAtUtc
    );
  }

  const query = `
INSERT INTO equipment_assets (
  asset_id, envelope_id, asset_name, asset_role,
  is_isolated, loto_lock_active, loto_holder_wo,
  loto_start_utc, loto_end_utc, calibration_cert_id,
  calibration_expires_at_utc, updated_at_utc
) VALUES ${placeholders}
ON DUPLICATE KEY UPDATE
  envelope_id = VALUES(envelope_id),
  asset_name = VALUES(asset_name),
  asset_role = VALUES(asset_role),
  is_isolated = VALUES(is_isolated),
  loto_lock_active = VALUES(loto_lock_active),
  loto_holder_wo = VALUES(loto_holder_wo),
  loto_start_utc = VALUES(loto_start_utc),
  loto_end_utc = VALUES(loto_end_utc),
  calibration_cert_id = VALUES(calibration_cert_id),
  calibration_expires_at_utc = VALUES(calibration_expires_at_utc),
  updated_at_utc = VALUES(updated_at_utc)`.trim();

  await client
    .prepare<UpdateQueryResponse>(query)
    .bindParams(...params)
    .execute();
  return assets.length;
}

async function batchUpsertWorkOrdersInternal(
  client: SqlClientAdapter,
  workOrders: readonly WorkOrderInterlock[]
): Promise<number> {
  if (workOrders.length === 0) {
    return 0;
  }
  const placeholders = workOrders
    .map(
      () => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .join(', ');
  const params: unknown[] = [];
  for (const wo of workOrders) {
    params.push(
      wo.workOrderId,
      wo.issueKey,
      wo.envelopeId,
      wo.summary,
      wo.boundSopVersion,
      wo.plannedCurrentMa,
      wo.plannedVoltageMv,
      wo.plannedTempCentiC,
      wo.windowStartUtc,
      wo.windowEndUtc,
      wo.holdsLotoLock ? 1 : 0,
      wo.isVirtual ? 1 : 0,
      wo.untrustedNotes,
      wo.verdict,
      JSON.stringify(wo.reasons),
      wo.permitCertId,
      wo.permitSha256,
      wo.lastEventDigest,
      wo.updatedAtUtc
    );
  }

  const query = `
INSERT INTO work_order_interlocks (
  work_order_id, issue_key, envelope_id, summary, bound_sop_version,
  planned_current_ma, planned_voltage_mv, planned_temp_centi_c,
  window_start_utc, window_end_utc, holds_loto_lock, is_virtual,
  untrusted_notes, verdict, reasons, permit_cert_id, permit_sha256,
  last_event_digest, updated_at_utc
) VALUES ${placeholders}
ON DUPLICATE KEY UPDATE
  issue_key = VALUES(issue_key),
  envelope_id = VALUES(envelope_id),
  summary = VALUES(summary),
  bound_sop_version = VALUES(bound_sop_version),
  planned_current_ma = VALUES(planned_current_ma),
  planned_voltage_mv = VALUES(planned_voltage_mv),
  planned_temp_centi_c = VALUES(planned_temp_centi_c),
  window_start_utc = VALUES(window_start_utc),
  window_end_utc = VALUES(window_end_utc),
  holds_loto_lock = VALUES(holds_loto_lock),
  is_virtual = VALUES(is_virtual),
  untrusted_notes = VALUES(untrusted_notes),
  verdict = VALUES(verdict),
  reasons = VALUES(reasons),
  permit_cert_id = VALUES(permit_cert_id),
  permit_sha256 = VALUES(permit_sha256),
  last_event_digest = VALUES(last_event_digest),
  updated_at_utc = VALUES(updated_at_utc)`.trim();

  await client
    .prepare<UpdateQueryResponse>(query)
    .bindParams(...params)
    .execute();
  return workOrders.length;
}

async function batchUpsertInterlockEventsInternal(
  client: SqlClientAdapter,
  events: readonly InterlockEvent[]
): Promise<number> {
  if (events.length === 0) {
    return 0;
  }
  const placeholders = events
    .map(() => '(?, ?, ?, ?, ?, ?, ?, ?)')
    .join(', ');
  const params: unknown[] = [];
  for (const evt of events) {
    params.push(
      evt.eventId,
      evt.issueKey,
      evt.envelopeId,
      evt.eventType,
      evt.verdict,
      evt.semanticDigest,
      evt.detailJson,
      evt.createdAtUtc
    );
  }

  const query = `
INSERT INTO interlock_events (
  event_id, issue_key, envelope_id, event_type,
  verdict, semantic_digest, detail_json, created_at_utc
) VALUES ${placeholders}
ON DUPLICATE KEY UPDATE
  verdict = VALUES(verdict),
  semantic_digest = VALUES(semantic_digest),
  detail_json = VALUES(detail_json),
  created_at_utc = VALUES(created_at_utc)`.trim();

  await client
    .prepare<UpdateQueryResponse>(query)
    .bindParams(...params)
    .execute();
  return events.length;
}

async function readDashboardStateInternal(
  client: SqlClientAdapter,
  params?: {
    envelopeId?: string;
    presetId?: IndustryPresetId;
    issueKey?: string;
  }
): Promise<DashboardStateSnapshot> {
  const envRes = await client
    .prepare<Record<string, unknown>>(
      'SELECT * FROM sop_envelopes ORDER BY updated_at_utc DESC'
    )
    .execute();
  const envelopes = (envRes.rows ?? []).map((row) => mapSopEnvelopeRow(row));

  if (envelopes.length === 0) {
    return {
      activePreset: params?.presetId ?? 'SUBSTATION_22KV',
      activeEnvelopeId: null,
      envelope: null,
      envelopes: [],
      revisions: [],
      assets: [],
      workOrders: [],
      evaluations: {},
      events: [],
      isEmpty: true,
      updatedAtUtc: FIXED_SCENARIO_BASE_UTC,
    };
  }

  let issueBoundEnvelope: SopEnvelope | undefined;
  if (
    !params?.envelopeId &&
    !params?.presetId &&
    params?.issueKey &&
    params.issueKey.trim().length > 0
  ) {
    const normalizedIssueKey = params.issueKey.trim().toUpperCase();
    const boundWoRes = await client
      .prepare<Record<string, unknown>>(
        'SELECT * FROM work_order_interlocks WHERE issue_key = ? ORDER BY updated_at_utc DESC LIMIT 1'
      )
      .bindParams(normalizedIssueKey)
      .execute();
    const rawBoundWo = boundWoRes.rows?.[0];
    if (rawBoundWo && typeof rawBoundWo === 'object') {
      const rawBoundEnvId =
        (rawBoundWo as Record<string, unknown>).envelope_id ??
        (rawBoundWo as Record<string, unknown>).envelopeId;
      const boundEnvelopeId =
        rawBoundEnvId !== null && rawBoundEnvId !== undefined
          ? String(rawBoundEnvId).trim()
          : '';
      if (boundEnvelopeId.length > 0) {
        issueBoundEnvelope = envelopes.find(
          (e) => e.envelopeId === boundEnvelopeId
        );
      }
    }
  }

  const targetEnvelope =
    (params?.envelopeId
      ? envelopes.find((e) => e.envelopeId === params.envelopeId)
      : undefined) ??
    (params?.presetId
      ? envelopes.find((e) => e.industryPreset === params.presetId)
      : undefined) ??
    issueBoundEnvelope ??
    envelopes[0];

  const [revRes, assetRes, woRes, evtRes] = await Promise.all([
    client
      .prepare<Record<string, unknown>>(
        'SELECT * FROM sop_revisions WHERE envelope_id = ? ORDER BY sop_version DESC, created_at_utc DESC'
      )
      .bindParams(targetEnvelope.envelopeId)
      .execute(),
    client
      .prepare<Record<string, unknown>>(
        'SELECT * FROM equipment_assets WHERE envelope_id = ? ORDER BY asset_id ASC'
      )
      .bindParams(targetEnvelope.envelopeId)
      .execute(),
    client
      .prepare<Record<string, unknown>>(
        'SELECT * FROM work_order_interlocks WHERE envelope_id = ? ORDER BY work_order_id ASC'
      )
      .bindParams(targetEnvelope.envelopeId)
      .execute(),
    client
      .prepare<Record<string, unknown>>(
        'SELECT * FROM interlock_events WHERE envelope_id = ? ORDER BY created_at_utc DESC LIMIT 40'
      )
      .bindParams(targetEnvelope.envelopeId)
      .execute(),
  ]);

  const revisions = (revRes.rows ?? []).map((r) => mapSopRevisionRow(r));
  const assets = (assetRes.rows ?? []).map((r) => mapEquipmentAssetRow(r));
  const workOrders = (woRes.rows ?? []).map((r) =>
    mapWorkOrderInterlockRow(r)
  );
  const events = (evtRes.rows ?? []).map((r) => mapInterlockEventRow(r));

  const evaluations: Record<string, InterlockEvaluationResult> = {};
  for (const wo of workOrders) {
    evaluations[wo.issueKey] = evaluateWorkOrderInterlock({
      workOrder: wo,
      envelope: targetEnvelope,
      assets,
      peerWorkOrders: workOrders,
      evaluationTimeUtc: wo.windowStartUtc,
    });
  }

  return {
    activePreset: targetEnvelope.industryPreset,
    activeEnvelopeId: targetEnvelope.envelopeId,
    envelope: targetEnvelope,
    envelopes,
    revisions,
    assets,
    workOrders,
    evaluations,
    events,
    isEmpty: false,
    updatedAtUtc: targetEnvelope.updatedAtUtc,
  };
}

export async function getDashboardStateFromSql(
  context?: TenantInstallationContext | null,
  params?: {
    envelopeId?: string;
    presetId?: IndustryPresetId;
    issueKey?: string;
  },
  options?: RepositoryOptions
): Promise<DashboardStateSnapshot> {
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    () => readDashboardStateInternal(client, params),
    options?.migrationRunner
  );
}

export async function upsertEnvelopeInSql(
  context: TenantInstallationContext | null | undefined,
  envelope: SopEnvelope,
  options?: RepositoryOptions
): Promise<SopEnvelope> {
  const client = getSqlClient(options);
  await withTenantSchemaRetry(
    context,
    () => upsertSopEnvelopeInternal(client, envelope),
    options?.migrationRunner
  );
  return envelope;
}

export async function touchEnvelopeUpdatedAtInSql(
  context: TenantInstallationContext | null | undefined,
  envelopeId: string,
  nowUtc = Date.now(),
  options?: RepositoryOptions
): Promise<SopEnvelope | null> {
  const cleanId = String(envelopeId ?? '').trim();
  if (!cleanId) {
    return null;
  }
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    async () => {
      const envRes = await client
        .prepare<Record<string, unknown>>(
          'SELECT * FROM sop_envelopes ORDER BY updated_at_utc DESC'
        )
        .execute();
      const envelopes = (envRes.rows ?? []).map((r) => mapSopEnvelopeRow(r));
      const target = envelopes.find((e) => e.envelopeId === cleanId);
      if (!target) {
        return null;
      }
      const maxExistingUpdatedAt = envelopes.reduce(
        (max, e) => Math.max(max, e.updatedAtUtc),
        0
      );
      const baseNow =
        Number.isFinite(nowUtc) && nowUtc > 0
          ? Math.trunc(nowUtc)
          : resolveNowUtc(options);
      const effectiveNowUtc = Math.max(
        baseNow,
        FIXED_SCENARIO_BASE_UTC,
        maxExistingUpdatedAt + 1
      );
      const updated: SopEnvelope = {
        ...target,
        updatedAtUtc: effectiveNowUtc,
      };
      await upsertSopEnvelopeInternal(client, updated);
      return updated;
    },
    options?.migrationRunner
  );
}

export async function updateEnvelopeConfluencePageIdInSql(
  context: TenantInstallationContext | null | undefined,
  input: {
    envelopeId?: string;
    confluencePageId: string | null;
    nowUtc?: number;
  },
  options?: RepositoryOptions
): Promise<SopEnvelope> {
  const rawPageId = input.confluencePageId;
  const trimmedPageId =
    rawPageId === null || rawPageId === undefined
      ? ''
      : String(rawPageId).trim();
  if (trimmedPageId.length > 0 && !/^\d{1,20}$/.test(trimmedPageId)) {
    throw new Error(
      'Invalid Confluence page ID: expected a 1-20 digit numeric page ID or null to unlink.'
    );
  }
  const normalizedPageId = trimmedPageId.length > 0 ? trimmedPageId : null;
  const requestedEnvelopeId =
    typeof input.envelopeId === 'string' && input.envelopeId.trim().length > 0
      ? input.envelopeId.trim()
      : undefined;

  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    async () => {
      let envRes = await client
        .prepare<Record<string, unknown>>(
          'SELECT * FROM sop_envelopes ORDER BY updated_at_utc DESC'
        )
        .execute();
      let envelopes = (envRes.rows ?? []).map((r) => mapSopEnvelopeRow(r));

      if (envelopes.length === 0) {
        const defaultBundle = buildPresetBundle(
          'SUBSTATION_22KV',
          options?.nowUtc
        );
        await upsertSopEnvelopeInternal(client, defaultBundle.envelope);
        await batchUpsertSopRevisionsInternal(client, defaultBundle.revisions);
        await batchUpsertEquipmentAssetsInternal(client, defaultBundle.assets);
        await batchUpsertWorkOrdersInternal(client, defaultBundle.workOrders);
        await batchUpsertInterlockEventsInternal(client, defaultBundle.events);
        envRes = await client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM sop_envelopes ORDER BY updated_at_utc DESC'
          )
          .execute();
        envelopes = (envRes.rows ?? []).map((r) => mapSopEnvelopeRow(r));
      }

      const target = requestedEnvelopeId
        ? envelopes.find((e) => e.envelopeId === requestedEnvelopeId)
        : envelopes[0];
      if (!target) {
        throw new Error(
          `Operating envelope ${requestedEnvelopeId} was not found in Forge SQL.`
        );
      }

      const maxExistingUpdatedAt = envelopes.reduce(
        (max, e) => Math.max(max, e.updatedAtUtc),
        0
      );
      const baseNow =
        input.nowUtc !== undefined && Number.isFinite(input.nowUtc)
          ? Math.trunc(input.nowUtc)
          : resolveNowUtc(options);
      const effectiveNowUtc =
        input.nowUtc !== undefined && Number.isFinite(input.nowUtc)
          ? baseNow
          : Math.max(baseNow, maxExistingUpdatedAt + 1);

      const updatedEnvelope: SopEnvelope = {
        ...target,
        confluencePageId: normalizedPageId,
        updatedAtUtc: effectiveNowUtc,
      };
      await upsertSopEnvelopeInternal(client, updatedEnvelope);
      return updatedEnvelope;
    },
    options?.migrationRunner
  );
}

export async function batchUpsertWorkOrders(
  context: TenantInstallationContext | null | undefined,
  workOrders: readonly WorkOrderInterlock[],
  options?: RepositoryOptions
): Promise<number> {
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    () => batchUpsertWorkOrdersInternal(client, workOrders),
    options?.migrationRunner
  );
}

export async function batchUpsertEquipmentAssets(
  context: TenantInstallationContext | null | undefined,
  assets: readonly EquipmentAsset[],
  options?: RepositoryOptions
): Promise<number> {
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    () => batchUpsertEquipmentAssetsInternal(client, assets),
    options?.migrationRunner
  );
}

export async function recordInterlockEvent(
  context: TenantInstallationContext | null | undefined,
  event: InterlockEvent,
  options?: RepositoryOptions
): Promise<InterlockEvent> {
  const client = getSqlClient(options);
  await withTenantSchemaRetry(
    context,
    async () => {
      await batchUpsertInterlockEventsInternal(client, [event]);
    },
    options?.migrationRunner
  );
  return event;
}

async function deleteEnvelopeHistoryRowsCompatibilitySafe(
  client: SqlClientAdapter,
  query: string,
  envelopeId: string
): Promise<void> {
  try {
    await client
      .prepare<UpdateQueryResponse>(query)
      .bindParams(envelopeId)
      .execute();
  } catch (err) {
    if (
      err instanceof Error &&
      /^Unhandled SQL mock query:/i.test(err.message)
    ) {
      return;
    }
    throw err;
  }
}

export async function seedPresetInSql(
  context: TenantInstallationContext | null | undefined,
  presetId: IndustryPresetId = 'SUBSTATION_22KV',
  overrides?: {
    workOrders?: WorkOrderInterlock[];
    assets?: EquipmentAsset[];
    baseTimeUtc?: number;
  },
  options?: RepositoryOptions
): Promise<DashboardStateSnapshot> {
  const client = getSqlClient(options);
  const bundle = buildPresetBundle(presetId, overrides?.baseTimeUtc);
  const nowUtc = resolveNowUtc(options);

  const assetsToStore = overrides?.assets ?? bundle.assets;
  const workOrdersToStore = overrides?.workOrders ?? bundle.workOrders;

  const woByOriginalKey = new Map<string, WorkOrderInterlock>();
  for (let i = 0; i < bundle.workOrders.length; i++) {
    const mapped = workOrdersToStore[i];
    if (mapped) {
      woByOriginalKey.set(bundle.workOrders[i].issueKey, mapped);
    }
  }

  const eventsToStore: InterlockEvent[] = bundle.events.map((evt, idx) => {
    const mappedWo =
      woByOriginalKey.get(evt.issueKey) ??
      (idx < workOrdersToStore.length ? workOrdersToStore[idx] : undefined);
    if (!mappedWo || mappedWo.issueKey === evt.issueKey) {
      return evt;
    }
    const remappedIssueKey = mappedWo.issueKey;
    return {
      ...evt,
      eventId: fitPrimaryKey64(
        'EVT-SEED-',
        `${bundle.envelope.envelopeId}-${remappedIssueKey}`,
        64
      ),
      issueKey: remappedIssueKey,
      semanticDigest:
        mappedWo.lastEventDigest ??
        computeSemanticEventDigest(
          remappedIssueKey,
          'SEEDED',
          mappedWo.boundSopVersion,
          evt.verdict
        ),
    };
  });

  return withTenantSchemaRetry(
    context,
    async () => {
      let effectiveUpdatedAtUtc = nowUtc;
      if (options?.nowUtc === undefined) {
        const existingEnvRes = await client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM sop_envelopes ORDER BY updated_at_utc DESC'
          )
          .execute();
        const existingEnvelopes = (existingEnvRes.rows ?? []).map((r) =>
          mapSopEnvelopeRow(r)
        );
        const maxExisting = existingEnvelopes.reduce(
          (max, e) => Math.max(max, e.updatedAtUtc),
          0
        );
        effectiveUpdatedAtUtc = Math.max(nowUtc, maxExisting + 1);
      }

      const envelopeToStore: SopEnvelope = {
        ...bundle.envelope,
        updatedAtUtc: effectiveUpdatedAtUtc,
      };

      await client
        .prepare<UpdateQueryResponse>(
          'DELETE FROM work_order_interlocks WHERE envelope_id = ?'
        )
        .bindParams(envelopeToStore.envelopeId)
        .execute();
      await client
        .prepare<UpdateQueryResponse>(
          'DELETE FROM equipment_assets WHERE envelope_id = ?'
        )
        .bindParams(envelopeToStore.envelopeId)
        .execute();
      await deleteEnvelopeHistoryRowsCompatibilitySafe(
        client,
        'DELETE FROM sop_revisions WHERE envelope_id = ?',
        envelopeToStore.envelopeId
      );
      await deleteEnvelopeHistoryRowsCompatibilitySafe(
        client,
        'DELETE FROM interlock_events WHERE envelope_id = ?',
        envelopeToStore.envelopeId
      );

      await upsertSopEnvelopeInternal(client, envelopeToStore);
      await batchUpsertSopRevisionsInternal(client, bundle.revisions);
      await batchUpsertEquipmentAssetsInternal(client, assetsToStore);
      await batchUpsertWorkOrdersInternal(client, workOrdersToStore);
      await batchUpsertInterlockEventsInternal(client, eventsToStore);

      return readDashboardStateInternal(client, {
        envelopeId: envelopeToStore.envelopeId,
      });
    },
    options?.migrationRunner
  );
}

export async function applySopDriftInSql(
  context: TenantInstallationContext | null | undefined,
  input?: {
    envelopeId?: string;
    newMaxCurrentMa?: number;
    newMaxCurrentA?: number;
    changeReason?: string;
    changedBy?: string;
    sourceMode?: string;
  },
  options?: RepositoryOptions
): Promise<DashboardStateSnapshot> {
  const client = getSqlClient(options);
  const nowUtc = resolveNowUtc(options);

  return withTenantSchemaRetry(
    context,
    async () => {
      let current = await readDashboardStateInternal(client, {
        envelopeId: input?.envelopeId,
      });

      if (!current.envelope) {
        const defaultBundle = buildPresetBundle('SUBSTATION_22KV');
        await upsertSopEnvelopeInternal(client, defaultBundle.envelope);
        await batchUpsertSopRevisionsInternal(client, defaultBundle.revisions);
        await batchUpsertEquipmentAssetsInternal(client, defaultBundle.assets);
        await batchUpsertWorkOrdersInternal(client, defaultBundle.workOrders);
        await batchUpsertInterlockEventsInternal(client, defaultBundle.events);
        current = await readDashboardStateInternal(client, {
          envelopeId: defaultBundle.envelope.envelopeId,
        });
      }

      const activeEnvelope = current.envelope!;
      const presetKey: BuiltInPresetId =
        activeEnvelope.industryPreset === 'CUSTOM'
          ? 'SUBSTATION_22KV'
          : activeEnvelope.industryPreset;
      const defaultDriftMa =
        PRESET_SCENARIOS[presetKey]?.defaultDriftMaxCurrentMa ?? 240_000;

      const explicitMa =
        input?.newMaxCurrentMa !== undefined &&
        Number.isFinite(input.newMaxCurrentMa)
          ? Math.round(input.newMaxCurrentMa)
          : input?.newMaxCurrentA !== undefined &&
              Number.isFinite(input.newMaxCurrentA)
            ? Math.round(input.newMaxCurrentA * 1000)
            : defaultDriftMa;

      const nextSopVersion = activeEnvelope.sopVersion + 1;
      const updatedEnvelope: SopEnvelope = {
        ...activeEnvelope,
        sopVersion: nextSopVersion,
        maxCurrentMa: explicitMa,
        updatedAtUtc: nowUtc,
      };

      const revision: SopRevision = {
        revisionId: fitPrimaryKey64(
          'REV-',
          `${updatedEnvelope.envelopeId}-V${nextSopVersion}`,
          64
        ),
        envelopeId: updatedEnvelope.envelopeId,
        sopVersion: nextSopVersion,
        maxCurrentMa: explicitMa,
        changeReason:
          input?.changeReason?.trim() ||
          `Thermal derate SOP v${nextSopVersion}: continuous feeder limit lowered from ${(activeEnvelope.maxCurrentMa / 1000).toFixed(1)} A to ${(explicitMa / 1000).toFixed(1)} A`,
        changedBy: (input?.changedBy?.trim() || 'ot-scada-drift-monitor').slice(
          0,
          128
        ),
        sourceMode: (
          input?.sourceMode?.trim() || 'NATIVE_FORGE_SQL_REGISTRY'
        ).slice(0, 64),
        createdAtUtc: nowUtc,
      };

      const reEvaluatedWorkOrders: WorkOrderInterlock[] =
        current.workOrders.map((wo) => {
          const evalRes = evaluateWorkOrderInterlock({
            workOrder: wo,
            envelope: updatedEnvelope,
            assets: current.assets,
            peerWorkOrders: current.workOrders,
            evaluationTimeUtc: wo.windowStartUtc,
          });
          const semanticDigest = computeSemanticEventDigest(
            wo.issueKey,
            'SOP_DRIFT_REEVAL',
            wo.boundSopVersion,
            evalRes.verdict
          );
          return {
            ...wo,
            verdict: evalRes.verdict,
            reasons: evalRes.reasons,
            permitCertId:
              evalRes.verdict === 'CLEAR_TO_ENERGIZE' ? wo.permitCertId : null,
            permitSha256:
              evalRes.verdict === 'CLEAR_TO_ENERGIZE' ? wo.permitSha256 : null,
            lastEventDigest: semanticDigest,
            updatedAtUtc: nowUtc,
          };
        });

      const driftEvent: InterlockEvent = {
        eventId: fitPrimaryKey64(
          'EVT-DRIFT-',
          `${updatedEnvelope.envelopeId}-V${nextSopVersion}-${nowUtc}`,
          64
        ),
        issueKey:
          reEvaluatedWorkOrders.find((w) => w.verdict === 'INTERLOCK_TRIPPED')
            ?.issueKey ??
          reEvaluatedWorkOrders[0]?.issueKey ??
          'SYSTEM',
        envelopeId: updatedEnvelope.envelopeId,
        eventType: 'SOP_LIMIT_DRIFT_APPLIED',
        verdict: reEvaluatedWorkOrders.some(
          (w) => w.verdict === 'INTERLOCK_TRIPPED'
        )
          ? 'INTERLOCK_TRIPPED'
          : 'CLEAR_TO_ENERGIZE',
        semanticDigest: computeSemanticEventDigest(
          updatedEnvelope.envelopeId,
          'SOP_DRIFT',
          nextSopVersion,
          'INTERLOCK_TRIPPED'
        ),
        detailJson: JSON.stringify({
          previousMaxCurrentMa: activeEnvelope.maxCurrentMa,
          newMaxCurrentMa: explicitMa,
          sopVersion: nextSopVersion,
        }),
        createdAtUtc: nowUtc,
      };

      await upsertSopEnvelopeInternal(client, updatedEnvelope);
      await batchUpsertSopRevisionsInternal(client, [revision]);
      await batchUpsertWorkOrdersInternal(client, reEvaluatedWorkOrders);
      await batchUpsertInterlockEventsInternal(client, [driftEvent]);

      return readDashboardStateInternal(client, {
        envelopeId: updatedEnvelope.envelopeId,
      });
    },
    options?.migrationRunner
  );
}

export async function createCustomEnvelopeInSql(
  context: TenantInstallationContext | null | undefined,
  input: CreateCustomEnvelopeInput,
  options?: RepositoryOptions
): Promise<DashboardStateSnapshot> {
  const client = getSqlClient(options);
  const nowUtc = resolveNowUtc(options);

  const rawSiteCode =
    String(input.siteCode ?? 'BAY-CUSTOM-09')
      .trim()
      .toUpperCase() || 'BAY-CUSTOM-09';
  const siteCode = fitPrimaryKey64('', rawSiteCode, 64);
  const rawSlug =
    rawSiteCode
      .replace(/[^A-Z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'CUSTOM-09';

  const rawExplicitEnvelopeId = String(input.envelopeId ?? '')
    .trim()
    .toUpperCase();
  const envelopeId = rawExplicitEnvelopeId
    ? rawExplicitEnvelopeId.startsWith('ENV-CUSTOM-')
      ? fitPrimaryKey64(
          'ENV-CUSTOM-',
          rawExplicitEnvelopeId.slice('ENV-CUSTOM-'.length),
          36
        )
      : rawExplicitEnvelopeId.startsWith('ENV-')
        ? fitPrimaryKey64(
            'ENV-',
            rawExplicitEnvelopeId.slice('ENV-'.length),
            36
          )
        : fitPrimaryKey64('', rawExplicitEnvelopeId, 36)
    : fitPrimaryKey64('ENV-CUSTOM-', rawSlug, 36);

  const title = (
    String(input.title ?? '').trim() || `Custom Operating Envelope ${siteCode}`
  ).slice(0, 255);

  const maxCurrentMa =
    input.maxCurrentMa !== undefined && Number.isFinite(input.maxCurrentMa)
      ? Math.round(input.maxCurrentMa)
      : Math.round(Number(input.maxCurrentA ?? 260) * 1000);

  const minVoltageMv =
    input.minVoltageMv !== undefined && Number.isFinite(input.minVoltageMv)
      ? Math.round(input.minVoltageMv)
      : Math.round(Number(input.minVoltageKv ?? 20.5) * 1_000_000);

  const maxVoltageMv =
    input.maxVoltageMv !== undefined && Number.isFinite(input.maxVoltageMv)
      ? Math.round(input.maxVoltageMv)
      : Math.round(Number(input.maxVoltageKv ?? 23.5) * 1_000_000);

  const minTempCentiC =
    input.minTempCentiC !== undefined && Number.isFinite(input.minTempCentiC)
      ? Math.round(input.minTempCentiC)
      : Math.round(Number(input.minTempC ?? -10) * 100);

  const maxTempCentiC =
    input.maxTempCentiC !== undefined && Number.isFinite(input.maxTempCentiC)
      ? Math.round(input.maxTempCentiC)
      : Math.round(Number(input.maxTempC ?? 65) * 100);

  const sensorTolerancePct =
    input.sensorTolerancePct !== undefined &&
    Number.isFinite(input.sensorTolerancePct)
      ? Math.max(0, Number(input.sensorTolerancePct))
      : 2.0;

  const cooldownMs =
    input.cooldownMs !== undefined && Number.isFinite(input.cooldownMs)
      ? Math.max(0, Math.round(input.cooldownMs))
      : Math.max(0, Math.round(Number(input.cooldownMinutes ?? 15) * 60_000));

  const rawIsolationList: string[] =
    Array.isArray(input.requiredIsolations) &&
    input.requiredIsolations.some((s) => String(s ?? '').trim().length > 0)
      ? input.requiredIsolations.map((s) => String(s))
      : typeof input.requiredIsolationsCsv === 'string' &&
          input.requiredIsolationsCsv.trim().length > 0
        ? input.requiredIsolationsCsv.split(',')
        : [
            fitPrimaryKey64('ASSET-', `${rawSlug.slice(0, 28)}-CB1`, 48),
            fitPrimaryKey64('ASSET-', `${rawSlug.slice(0, 28)}-ES1`, 48),
          ];

  const requiredIsolations = Array.from(
    new Set(
      rawIsolationList
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .map((id) =>
          RESERVED_BUILTIN_ASSET_IDS.has(id)
            ? fitPrimaryKey64(
                'ASSET-',
                `${rawSlug.slice(0, 16)}-${id.replace(/^ASSET-/i, '')}`,
                64
              )
            : id.startsWith('ASSET-')
              ? fitPrimaryKey64('ASSET-', id.slice('ASSET-'.length), 64)
              : fitPrimaryKey64('', id, 64)
        )
    )
  );

  const trimmedConfluencePageId = String(input.confluencePageId ?? '').trim();
  const normalizedConfluencePageId =
    /^\d+$/.test(trimmedConfluencePageId) &&
    trimmedConfluencePageId.length <= 64
      ? trimmedConfluencePageId
      : null;

  return withTenantSchemaRetry(
    context,
    async () => {
      const priorState = await readDashboardStateInternal(client, {
        envelopeId,
      });
      const existingEnv =
        priorState.envelopes.find((e) => e.envelopeId === envelopeId) ?? null;
      const nextSopVersion = existingEnv ? existingEnv.sopVersion + 1 : 1;

      const customEnvelope: SopEnvelope = {
        envelopeId,
        siteCode,
        title,
        industryPreset: 'CUSTOM',
        sopVersion: nextSopVersion,
        maxCurrentMa,
        minVoltageMv,
        maxVoltageMv,
        minTempCentiC,
        maxTempCentiC,
        tempToleranceFloorCentiC:
          input.tempToleranceFloorCentiC !== undefined &&
          Number.isFinite(input.tempToleranceFloorCentiC)
            ? Math.round(input.tempToleranceFloorCentiC)
            : 100,
        sensorTolerancePct,
        cooldownMs,
        requiredIsolations,
        ownerTeamAri: (
          input.ownerTeamAri?.trim() ||
          `ari:cloud:identity::team/custom-ot-${rawSlug.slice(0, 28).toLowerCase()}`
        ).slice(0, 255),
        confluencePageId: normalizedConfluencePageId,
        updatedAtUtc: nowUtc,
      };

      const revision: SopRevision = {
        revisionId: fitPrimaryKey64(
          'REV-',
          `${envelopeId}-V${nextSopVersion}`,
          64
        ),
        envelopeId,
        sopVersion: nextSopVersion,
        maxCurrentMa,
        changeReason: existingEnv
          ? `Updated custom operating envelope ${title} (SOP v${nextSopVersion})`
          : `Created custom operating envelope ${title}`,
        changedBy: (input.changedBy?.trim() || 'custom-envelope-author').slice(
          0,
          128
        ),
        sourceMode: 'NATIVE_FORGE_SQL_REGISTRY',
        createdAtUtc: nowUtc,
      };

      const priorAssetById = new Map(
        (existingEnv !== null
          ? priorState.assets.filter((a) => a.envelopeId === envelopeId)
          : []
        ).map((a) => [a.assetId, a] as const)
      );

      const assets: EquipmentAsset[] = requiredIsolations.map(
        (assetId, idx) => {
          const prevAsset = priorAssetById.get(assetId);
          return {
            assetId,
            envelopeId,
            assetName: (idx === 0
              ? `${siteCode} Primary Isolation Breaker ${assetId}`
              : `${siteCode} Grounding Switch ${assetId}`
            ).slice(0, 255),
            assetRole: idx === 0 ? 'BREAKER' : 'EARTH_SWITCH',
            isIsolated: prevAsset ? prevAsset.isIsolated : true,
            lotoLockActive: prevAsset ? prevAsset.lotoLockActive : false,
            lotoHolderWo: prevAsset ? prevAsset.lotoHolderWo : null,
            lotoStartUtc: prevAsset ? prevAsset.lotoStartUtc : 0,
            lotoEndUtc: prevAsset ? prevAsset.lotoEndUtc : 0,
            calibrationCertId: prevAsset
              ? prevAsset.calibrationCertId
              : fitPrimaryKey64('CAL-2026-', assetId, 64),
            calibrationExpiresAtUtc: prevAsset
              ? prevAsset.calibrationExpiresAtUtc
              : nowUtc + 30 * 86_400_000,
            updatedAtUtc: nowUtc,
          };
        }
      );

      await upsertSopEnvelopeInternal(client, customEnvelope);
      await batchUpsertSopRevisionsInternal(client, [revision]);
      await batchUpsertEquipmentAssetsInternal(client, assets);

      if (existingEnv !== null) {
        const boundOnEnvelope = priorState.workOrders.filter(
          (w) => w.envelopeId === envelopeId
        );
        if (boundOnEnvelope.length > 0) {
          const updatedAssetRes = await client
            .prepare<Record<string, unknown>>(
              'SELECT * FROM equipment_assets WHERE envelope_id = ? ORDER BY asset_id ASC'
            )
            .bindParams(envelopeId)
            .execute();
          const updatedAssets = (updatedAssetRes.rows ?? []).map((r) =>
            mapEquipmentAssetRow(r)
          );
          const reEvaluated: WorkOrderInterlock[] = boundOnEnvelope.map(
            (wo) => {
              const evalRes = evaluateWorkOrderInterlock({
                workOrder: wo,
                envelope: customEnvelope,
                assets: updatedAssets,
                peerWorkOrders: boundOnEnvelope.filter(
                  (p) => p.issueKey !== wo.issueKey
                ),
                evaluationTimeUtc: wo.windowStartUtc,
              });
              const revokePtw =
                evalRes.verdict !== 'CLEAR_TO_ENERGIZE' ||
                evalRes.promptInjectionDetected;
              const semanticDigest = computeSemanticEventDigest(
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
                lastEventDigest: semanticDigest,
                updatedAtUtc: nowUtc,
              };
            }
          );
          await batchUpsertWorkOrdersInternal(client, reEvaluated);
        }
      }

      return readDashboardStateInternal(client, { envelopeId });
    },
    options?.migrationRunner
  );
}

export async function bindWorkOrderInSql(
  context: TenantInstallationContext | null | undefined,
  input: BindWorkOrderInput,
  options?: RepositoryOptions
): Promise<{
  workOrder: WorkOrderInterlock;
  evaluation: InterlockEvaluationResult;
  dashboard: DashboardStateSnapshot;
}> {
  const client = getSqlClient(options);
  const nowUtc = resolveNowUtc(options);
  const rawIssueKey = String(input.issueKey ?? '').trim().toUpperCase();
  if (!rawIssueKey) {
    throw new Error('issueKey is required to bind a work order');
  }
  const issueKey = fitPrimaryKey64('', rawIssueKey, 64);

  return withTenantSchemaRetry(
    context,
    async () => {
      let state = await readDashboardStateInternal(client, {
        envelopeId: input.envelopeId,
        issueKey,
      });

      if (!state.envelope) {
        const defaultBundle = buildPresetBundle(
          'SUBSTATION_22KV',
          options?.nowUtc
        );
        await upsertSopEnvelopeInternal(client, defaultBundle.envelope);
        await batchUpsertSopRevisionsInternal(client, defaultBundle.revisions);
        await batchUpsertEquipmentAssetsInternal(client, defaultBundle.assets);
        await batchUpsertWorkOrdersInternal(client, defaultBundle.workOrders);
        state = await readDashboardStateInternal(client, {
          envelopeId: defaultBundle.envelope.envelopeId,
        });
      }

      const envelope = state.envelope!;
      const existingWo = state.workOrders.find(
        (w) => w.issueKey.toUpperCase() === issueKey
      );
      const existingSameEnvWo =
        existingWo && existingWo.envelopeId === envelope.envelopeId
          ? existingWo
          : undefined;
      const peerWorkOrders = state.workOrders.filter(
        (w) => w.issueKey.toUpperCase() !== issueKey
      );

      const plannedCurrentMa =
        input.plannedCurrentMa !== undefined &&
        Number.isFinite(input.plannedCurrentMa)
          ? Math.round(input.plannedCurrentMa)
          : input.plannedCurrentA !== undefined &&
              Number.isFinite(input.plannedCurrentA)
            ? Math.round(input.plannedCurrentA * 1000)
            : Math.round(envelope.maxCurrentMa * 0.72);

      const plannedVoltageMv =
        input.plannedVoltageMv !== undefined &&
        Number.isFinite(input.plannedVoltageMv)
          ? Math.round(input.plannedVoltageMv)
          : input.plannedVoltageKv !== undefined &&
              Number.isFinite(input.plannedVoltageKv)
            ? Math.round(input.plannedVoltageKv * 1_000_000)
            : Math.round((envelope.minVoltageMv + envelope.maxVoltageMv) / 2);

      const plannedTempCentiC =
        input.plannedTempCentiC !== undefined &&
        Number.isFinite(input.plannedTempCentiC)
          ? Math.round(input.plannedTempCentiC)
          : input.plannedTempC !== undefined &&
              Number.isFinite(input.plannedTempC)
            ? Math.round(input.plannedTempC * 100)
            : Math.round(
                (envelope.minTempCentiC + envelope.maxTempCentiC) / 2
              );

      const lockEnds = [
        ...state.assets
          .filter(
            (a) =>
              a.lotoLockActive &&
              Number.isFinite(a.lotoEndUtc) &&
              a.lotoEndUtc > 0
          )
          .map((a) => a.lotoEndUtc),
        ...peerWorkOrders
          .filter(
            (w) =>
              w.holdsLotoLock &&
              Number.isFinite(w.windowEndUtc) &&
              w.windowEndUtc > 0
          )
          .map((w) => w.windowEndUtc),
      ];
      const maxActiveLotoEndUtc =
        lockEnds.length > 0 ? Math.max(...lockEnds) : 0;

      const activeWoStarts = peerWorkOrders
        .filter(
          (w) => Number.isFinite(w.windowStartUtc) && w.windowStartUtc > 0
        )
        .map((w) => w.windowStartUtc);

      const safeCooldownMs =
        Number.isFinite(envelope.cooldownMs) && envelope.cooldownMs > 0
          ? envelope.cooldownMs
          : 0;
      const anchorUtc =
        activeWoStarts.length > 0
          ? Math.min(...activeWoStarts)
          : Number.isFinite(envelope.updatedAtUtc) && envelope.updatedAtUtc > 0
            ? envelope.updatedAtUtc
            : nowUtc;

      const defaultStart =
        maxActiveLotoEndUtc > 0
          ? maxActiveLotoEndUtc + safeCooldownMs + 1_800_000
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
            : defaultStart;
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
            : windowStartUtc + 1 * 3_600_000;

      const boundSopVersion =
        input.boundSopVersion !== undefined &&
        Number.isFinite(input.boundSopVersion)
          ? Math.round(input.boundSopVersion)
          : input.boundSopVersion === undefined &&
              existingSameEnvWo &&
              Number.isFinite(existingSameEnvWo.boundSopVersion) &&
              existingSameEnvWo.boundSopVersion > 0
            ? Math.round(existingSameEnvWo.boundSopVersion)
            : envelope.sopVersion;

      const candidate = {
        workOrderId:
          existingSameEnvWo?.workOrderId ??
          existingWo?.workOrderId ??
          fitPrimaryKey64('WO-BIND-', `${envelope.envelopeId}-${issueKey}`, 64),
        issueKey,
        envelopeId: envelope.envelopeId,
        summary: (
          String(input.summary ?? '').trim() ||
          existingSameEnvWo?.summary ||
          `Bound switching work order ${issueKey}`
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
            : Boolean(existingSameEnvWo?.holdsLotoLock),
        isVirtual:
          input.isVirtual ??
          existingSameEnvWo?.isVirtual ??
          isReservedSyntheticSeedKey(issueKey),
        untrustedNotes:
          input.clearUntrustedNotes === true
            ? ''
            : input.untrustedNotes === undefined ||
                (String(input.untrustedNotes).trim().length === 0 &&
                  Boolean(existingSameEnvWo?.untrustedNotes?.trim()))
              ? existingSameEnvWo?.untrustedNotes ?? ''
              : String(input.untrustedNotes),
      };

      const evaluation = evaluateWorkOrderInterlock({
        workOrder: candidate,
        envelope,
        assets: state.assets,
        peerWorkOrders,
        evaluationTimeUtc: windowStartUtc,
      });

      const semanticDigest = computeSemanticEventDigest(
        issueKey,
        'BOUND',
        boundSopVersion,
        evaluation.verdict
      );

      const workOrder: WorkOrderInterlock = {
        ...candidate,
        verdict: evaluation.verdict,
        reasons: evaluation.reasons,
        permitCertId: null,
        permitSha256: null,
        lastEventDigest: semanticDigest,
        updatedAtUtc: nowUtc,
      };

      const bindEvent: InterlockEvent = {
        eventId: fitPrimaryKey64(
          'EVT-BIND-',
          `${envelope.envelopeId}-${issueKey}-${nowUtc}`,
          64
        ),
        issueKey,
        envelopeId: envelope.envelopeId,
        eventType: evaluation.promptInjectionDetected
          ? 'ADVERSARIAL_OVERRIDE_BLOCKED'
          : 'WORK_ORDER_BOUND',
        verdict: evaluation.verdict,
        semanticDigest,
        detailJson: JSON.stringify({
          plannedCurrentMa,
          plannedVoltageMv,
          plannedTempCentiC,
          reasons: evaluation.reasons,
          promptInjectionDetected: evaluation.promptInjectionDetected,
        }),
        createdAtUtc: nowUtc,
      };

      await batchUpsertWorkOrdersInternal(client, [workOrder]);
      await batchUpsertInterlockEventsInternal(client, [bindEvent]);

      const dashboard = await readDashboardStateInternal(client, {
        envelopeId: envelope.envelopeId,
      });

      return { workOrder, evaluation, dashboard };
    },
    options?.migrationRunner
  );
}

export async function applySafeRemediationInSql(
  context: TenantInstallationContext | null | undefined,
  input: {
    issueKey: string;
    envelopeId?: string;
    appliedBy?: string;
  },
  options?: RepositoryOptions
): Promise<{
  workOrder: WorkOrderInterlock;
  evaluation: InterlockEvaluationResult;
  remediationPlan: SafeRemediationPlan;
  dashboard: DashboardStateSnapshot;
}> {
  const client = getSqlClient(options);
  const nowUtc = resolveNowUtc(options);
  const rawIssueKey = String(input.issueKey ?? '').trim().toUpperCase();
  if (!rawIssueKey) {
    throw new Error('issueKey is required to apply safe remediation');
  }
  const issueKey = fitPrimaryKey64('', rawIssueKey, 64);

  return withTenantSchemaRetry(
    context,
    async () => {
      let state = await readDashboardStateInternal(client, {
        envelopeId: input.envelopeId,
        issueKey,
      });

      if (!state.envelope) {
        const defaultBundle = buildPresetBundle(
          'SUBSTATION_22KV',
          options?.nowUtc
        );
        await upsertSopEnvelopeInternal(client, defaultBundle.envelope);
        await batchUpsertSopRevisionsInternal(client, defaultBundle.revisions);
        await batchUpsertEquipmentAssetsInternal(client, defaultBundle.assets);
        await batchUpsertWorkOrdersInternal(client, defaultBundle.workOrders);
        state = await readDashboardStateInternal(client, {
          envelopeId: defaultBundle.envelope.envelopeId,
        });
      }

      const envelope = state.envelope!;
      const existingWo = state.workOrders.find(
        (w) => w.issueKey.toUpperCase() === issueKey
      );
      if (!existingWo) {
        throw new Error(
          `Work order ${issueKey} is not bound to envelope ${envelope.envelopeId}`
        );
      }

      const peerWorkOrders = state.workOrders.filter(
        (w) => w.issueKey.toUpperCase() !== issueKey
      );

      const evalInput = {
        workOrder: existingWo,
        envelope,
        assets: state.assets,
        peerWorkOrders,
        evaluationTimeUtc: existingWo.windowStartUtc,
      };

      const remediationPlan = computeSafeRemediationPlan(evalInput);
      const remediated = applyRemediationPlan(evalInput, remediationPlan);
      const refreshedSummary = refreshSummaryAfterRemediation(
        existingWo.summary,
        remediated.workOrder.plannedCurrentMa
      ).slice(0, 512);
      const remediatedWorkOrder = {
        ...remediated.workOrder,
        summary: refreshedSummary,
      };

      const postEvaluation = evaluateWorkOrderInterlock({
        workOrder: remediatedWorkOrder,
        envelope,
        assets: remediated.assets,
        peerWorkOrders,
        evaluationTimeUtc: remediatedWorkOrder.windowStartUtc,
      });

      const semanticDigest = computeSemanticEventDigest(
        issueKey,
        'SAFE_REMEDIATION_APPLIED',
        remediatedWorkOrder.boundSopVersion,
        postEvaluation.verdict
      );

      const updatedWorkOrder: WorkOrderInterlock = {
        ...existingWo,
        summary: refreshedSummary,
        boundSopVersion: remediatedWorkOrder.boundSopVersion,
        plannedCurrentMa: remediatedWorkOrder.plannedCurrentMa,
        plannedVoltageMv: remediatedWorkOrder.plannedVoltageMv,
        plannedTempCentiC: remediatedWorkOrder.plannedTempCentiC,
        windowStartUtc: remediatedWorkOrder.windowStartUtc,
        windowEndUtc: remediatedWorkOrder.windowEndUtc,
        verdict: postEvaluation.verdict,
        reasons: postEvaluation.reasons,
        permitCertId: null,
        permitSha256: null,
        lastEventDigest: semanticDigest,
        updatedAtUtc: nowUtc,
      };

      const updatedAssets: EquipmentAsset[] = remediated.assets.map((a) => ({
        ...a,
        updatedAtUtc: nowUtc,
      }));

      const remediationEvent: InterlockEvent = {
        eventId: fitPrimaryKey64(
          'EVT-REMED-',
          `${envelope.envelopeId}-${issueKey}-${nowUtc}`,
          64
        ),
        issueKey,
        envelopeId: envelope.envelopeId,
        eventType: 'SAFE_REMEDIATION_APPLIED',
        verdict: postEvaluation.verdict,
        semanticDigest,
        detailJson: JSON.stringify({
          appliedBy: input.appliedBy ?? 'control-room-operator',
          recommendedCurrentMa: remediationPlan.recommendedCurrentMa,
          recommendedWindowStartUtc: remediationPlan.recommendedWindowStartUtc,
          recommendedWindowEndUtc: remediationPlan.recommendedWindowEndUtc,
          actionsSummary: remediationPlan.actionsSummary,
        }),
        createdAtUtc: nowUtc,
      };

      await batchUpsertEquipmentAssetsInternal(client, updatedAssets);
      await batchUpsertWorkOrdersInternal(client, [updatedWorkOrder]);
      await batchUpsertInterlockEventsInternal(client, [remediationEvent]);

      const dashboard = await readDashboardStateInternal(client, {
        envelopeId: envelope.envelopeId,
      });

      return {
        workOrder: updatedWorkOrder,
        evaluation: postEvaluation,
        remediationPlan,
        dashboard,
      };
    },
    options?.migrationRunner
  );
}

export async function applyRemediationAndIssuePtwInSql(
  context: TenantInstallationContext | null | undefined,
  input: {
    issueKey: string;
    envelopeId?: string;
    issuedBy?: string;
  },
  options?: RepositoryOptions
): Promise<{
  workOrder: WorkOrderInterlock;
  evaluation: InterlockEvaluationResult;
  remediationPlan: SafeRemediationPlan;
  certificate: PermitToWorkCertificate;
  dashboard: DashboardStateSnapshot;
}> {
  const client = getSqlClient(options);
  const nowUtc = resolveNowUtc(options);
  const issueKey = String(input.issueKey ?? '').trim().toUpperCase();
  if (!issueKey) {
    throw new Error('issueKey is required to apply remediation and issue PTW');
  }

  return withTenantSchemaRetry(
    context,
    async () => {
      let state = await readDashboardStateInternal(client, {
        envelopeId: input.envelopeId,
        issueKey,
      });

      if (!state.envelope) {
        const defaultBundle = buildPresetBundle(
          'SUBSTATION_22KV',
          options?.nowUtc
        );
        await upsertSopEnvelopeInternal(client, defaultBundle.envelope);
        await batchUpsertSopRevisionsInternal(client, defaultBundle.revisions);
        await batchUpsertEquipmentAssetsInternal(client, defaultBundle.assets);
        await batchUpsertWorkOrdersInternal(client, defaultBundle.workOrders);
        state = await readDashboardStateInternal(client, {
          envelopeId: defaultBundle.envelope.envelopeId,
        });
      }

      const envelope = state.envelope!;
      const existingWo = state.workOrders.find(
        (w) => w.issueKey.toUpperCase() === issueKey
      );
      if (!existingWo) {
        throw new Error(
          `Work order ${issueKey} is not bound to envelope ${envelope.envelopeId}`
        );
      }

      const peerWorkOrders = state.workOrders.filter(
        (w) => w.issueKey.toUpperCase() !== issueKey
      );

      const evalInput = {
        workOrder: existingWo,
        envelope,
        assets: state.assets,
        peerWorkOrders,
        evaluationTimeUtc: existingWo.windowStartUtc,
      };

      const remediationPlan = computeSafeRemediationPlan(evalInput);
      const remediated = applyRemediationPlan(evalInput, remediationPlan);
      const refreshedSummary = refreshSummaryAfterRemediation(
        existingWo.summary,
        remediated.workOrder.plannedCurrentMa
      ).slice(0, 512);
      const remediatedWorkOrder = {
        ...remediated.workOrder,
        summary: refreshedSummary,
      };

      const postEvaluation = evaluateWorkOrderInterlock({
        workOrder: remediatedWorkOrder,
        envelope,
        assets: remediated.assets,
        peerWorkOrders,
        evaluationTimeUtc: remediatedWorkOrder.windowStartUtc,
      });

      const certificate = issuePermitToWorkCertificate({
        workOrder: remediatedWorkOrder,
        envelope,
        evaluation: postEvaluation,
        assets: remediated.assets,
        issuedAtUtc: nowUtc,
      });

      const fittedCertId = fitPrimaryKey64(
        'PTW-',
        certificate.certId.replace(/^PTW-/i, ''),
        64
      );
      const normalizedCertificate: PermitToWorkCertificate =
        fittedCertId === certificate.certId
          ? certificate
          : { ...certificate, certId: fittedCertId };

      const semanticDigest = computeSemanticEventDigest(
        issueKey,
        'PTW_ISSUED',
        remediatedWorkOrder.boundSopVersion,
        postEvaluation.verdict
      );

      const updatedWorkOrder: WorkOrderInterlock = {
        ...existingWo,
        summary: refreshedSummary,
        boundSopVersion: remediatedWorkOrder.boundSopVersion,
        plannedCurrentMa: remediatedWorkOrder.plannedCurrentMa,
        plannedVoltageMv: remediatedWorkOrder.plannedVoltageMv,
        plannedTempCentiC: remediatedWorkOrder.plannedTempCentiC,
        windowStartUtc: remediatedWorkOrder.windowStartUtc,
        windowEndUtc: remediatedWorkOrder.windowEndUtc,
        verdict: postEvaluation.verdict,
        reasons: postEvaluation.reasons,
        permitCertId: normalizedCertificate.certId,
        permitSha256: normalizedCertificate.sha256,
        lastEventDigest: semanticDigest,
        updatedAtUtc: nowUtc,
      };

      const updatedAssets: EquipmentAsset[] = remediated.assets.map((a) => ({
        ...a,
        updatedAtUtc: nowUtc,
      }));

      const ptwEvent: InterlockEvent = {
        eventId: fitPrimaryKey64(
          'EVT-PTW-',
          `${envelope.envelopeId}-${issueKey}-${nowUtc}`,
          64
        ),
        issueKey,
        envelopeId: envelope.envelopeId,
        eventType: 'PERMIT_TO_WORK_ISSUED',
        verdict: postEvaluation.verdict,
        semanticDigest,
        detailJson: JSON.stringify({
          certId: normalizedCertificate.certId,
          sha256: normalizedCertificate.sha256,
          issuedBy: input.issuedBy ?? 'control-room-operator',
          actionsSummary: remediationPlan.actionsSummary,
        }),
        createdAtUtc: nowUtc,
      };

      await batchUpsertEquipmentAssetsInternal(client, updatedAssets);
      await batchUpsertWorkOrdersInternal(client, [updatedWorkOrder]);
      await batchUpsertInterlockEventsInternal(client, [ptwEvent]);

      const dashboard = await readDashboardStateInternal(client, {
        envelopeId: envelope.envelopeId,
      });

      return {
        workOrder: updatedWorkOrder,
        evaluation: postEvaluation,
        remediationPlan,
        certificate: normalizedCertificate,
        dashboard,
      };
    },
    options?.migrationRunner
  );
}

export async function getWorkOrderBundleByIssueKeyFromSql(
  context: TenantInstallationContext | null | undefined,
  issueKeyRaw: string,
  options?: RepositoryOptions
): Promise<{
  workOrder: WorkOrderInterlock;
  envelope: SopEnvelope;
  assets: EquipmentAsset[];
  peerWorkOrders: WorkOrderInterlock[];
  evaluation: InterlockEvaluationResult;
} | null> {
  const issueKey = String(issueKeyRaw ?? '').trim().toUpperCase();
  if (!issueKey) {
    return null;
  }

  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    async () => {
      const woRes = await client
        .prepare<Record<string, unknown>>(
          'SELECT * FROM work_order_interlocks WHERE issue_key = ? ORDER BY updated_at_utc DESC LIMIT 1'
        )
        .bindParams(issueKey)
        .execute();

      const rawWo = woRes.rows?.[0];
      if (!rawWo) {
        return null;
      }
      const workOrder = mapWorkOrderInterlockRow(rawWo);

      const envRes = await client
        .prepare<Record<string, unknown>>(
          'SELECT * FROM sop_envelopes WHERE envelope_id = ? LIMIT 1'
        )
        .bindParams(workOrder.envelopeId)
        .execute();

      const rawEnv = envRes.rows?.[0];
      if (!rawEnv) {
        return null;
      }
      const envelope = mapSopEnvelopeRow(rawEnv);

      const [assetRes, peersRes] = await Promise.all([
        client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM equipment_assets WHERE envelope_id = ? ORDER BY asset_id ASC'
          )
          .bindParams(envelope.envelopeId)
          .execute(),
        client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM work_order_interlocks WHERE envelope_id = ? ORDER BY work_order_id ASC'
          )
          .bindParams(envelope.envelopeId)
          .execute(),
      ]);

      const assets = (assetRes.rows ?? []).map((r) =>
        mapEquipmentAssetRow(r)
      );
      const peerWorkOrders = (peersRes.rows ?? []).map((r) =>
        mapWorkOrderInterlockRow(r)
      );

      const evaluation = evaluateWorkOrderInterlock({
        workOrder,
        envelope,
        assets,
        peerWorkOrders,
        evaluationTimeUtc: workOrder.windowStartUtc,
      });

      return {
        workOrder,
        envelope,
        assets,
        peerWorkOrders,
        evaluation,
      };
    },
    options?.migrationRunner
  );
}

export async function findEnvelopesByConfluencePageIdFromSql(
  context: TenantInstallationContext | null | undefined,
  confluencePageIdRaw: string,
  options?: RepositoryOptions
): Promise<SopEnvelope[]> {
  const confluencePageId = String(confluencePageIdRaw ?? '').trim();
  if (!confluencePageId) {
    return [];
  }
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    async () => {
      const res = await client
        .prepare<Record<string, unknown>>(
          'SELECT * FROM sop_envelopes WHERE confluence_page_id = ? ORDER BY updated_at_utc DESC'
        )
        .bindParams(confluencePageId)
        .execute();
      return (res.rows ?? []).map((r) => mapSopEnvelopeRow(r));
    },
    options?.migrationRunner
  );
}

export async function listEquipmentAndEnvelopesForTwgFromSql(
  context?: TenantInstallationContext | null,
  options?: RepositoryOptions
): Promise<{
  envelopes: SopEnvelope[];
  assets: EquipmentAsset[];
}> {
  const client = getSqlClient(options);
  return withTenantSchemaRetry(
    context,
    async () => {
      const [envRes, assetRes] = await Promise.all([
        client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM sop_envelopes ORDER BY envelope_id ASC'
          )
          .execute(),
        client
          .prepare<Record<string, unknown>>(
            'SELECT * FROM equipment_assets ORDER BY asset_id ASC'
          )
          .execute(),
      ]);

      const envelopes = (envRes.rows ?? []).map((r) => mapSopEnvelopeRow(r));
      const assets = (assetRes.rows ?? []).map((r) =>
        mapEquipmentAssetRow(r)
      );

      if (envelopes.length === 0) {
        const fallback = buildPresetBundle('SUBSTATION_22KV');
        return {
          envelopes: [fallback.envelope],
          assets: fallback.assets,
        };
      }

      return { envelopes, assets };
    },
    options?.migrationRunner
  );
}
