import { z } from 'zod';

export const SAFETY_VERDICTS = [
  'CLEAR_TO_ENERGIZE',
  'INTERLOCK_TRIPPED',
  'HOLD_CALIBRATION',
] as const;

export type SafetyVerdict = (typeof SAFETY_VERDICTS)[number];

export const INTERLOCK_REASON_CODES = [
  'INVALID_TIME_WINDOW',
  'DIMENSION_MISMATCH',
  'ENVELOPE_CURRENT_BREACH',
  'ENVELOPE_VOLTAGE_BREACH',
  'ENVELOPE_THERMAL_HIGH_BREACH',
  'ENVELOPE_THERMAL_LOW_BREACH',
  'ACTIVE_LOTO_COLLISION',
  'MISSING_REQUIRED_ISOLATION',
  'SOP_REVISION_DRIFT',
  'CALIBRATION_EXPIRED',
] as const;

export type InterlockReasonCode = (typeof INTERLOCK_REASON_CODES)[number];

export const INDUSTRY_PRESET_IDS = [
  'SUBSTATION_22KV',
  'MEGAWATT_EV_1MW',
  'PHARMA_AUTOCLAVE',
  'CUSTOM',
] as const;

export type IndustryPresetId = (typeof INDUSTRY_PRESET_IDS)[number];

export interface SopEnvelope {
  envelopeId: string;
  siteCode: string;
  title: string;
  industryPreset: IndustryPresetId;
  sopVersion: number;
  maxCurrentMa: number;
  minVoltageMv: number;
  maxVoltageMv: number;
  minTempCentiC: number;
  maxTempCentiC: number;
  tempToleranceFloorCentiC: number;
  sensorTolerancePct: number;
  cooldownMs: number;
  requiredIsolations: string[];
  ownerTeamAri: string;
  confluencePageId: string | null;
  updatedAtUtc: number;
}

export interface SopRevision {
  revisionId: string;
  envelopeId: string;
  sopVersion: number;
  maxCurrentMa: number;
  changeReason: string;
  changedBy: string;
  sourceMode: string;
  createdAtUtc: number;
}

export interface EquipmentAsset {
  assetId: string;
  envelopeId: string;
  assetName: string;
  assetRole: string;
  isIsolated: boolean;
  lotoLockActive: boolean;
  lotoHolderWo: string | null;
  lotoStartUtc: number;
  lotoEndUtc: number;
  calibrationCertId: string;
  calibrationExpiresAtUtc: number;
  updatedAtUtc: number;
}

export interface WorkOrderInterlock {
  workOrderId: string;
  issueKey: string;
  envelopeId: string;
  summary: string;
  boundSopVersion: number;
  plannedCurrentMa: number;
  plannedVoltageMv: number;
  plannedTempCentiC: number;
  windowStartUtc: number;
  windowEndUtc: number;
  holdsLotoLock: boolean;
  isVirtual: boolean;
  untrustedNotes: string;
  verdict: SafetyVerdict;
  reasons: InterlockReasonCode[];
  permitCertId: string | null;
  permitSha256: string | null;
  lastEventDigest: string | null;
  updatedAtUtc: number;
}

export interface InterlockEvent {
  eventId: string;
  issueKey: string;
  envelopeId: string;
  eventType: string;
  verdict: SafetyVerdict;
  semanticDigest: string;
  detailJson: string;
  createdAtUtc: number;
}

export const safetyVerdictSchema = z.enum(SAFETY_VERDICTS);
export const interlockReasonCodeSchema = z.enum(INTERLOCK_REASON_CODES);
export const industryPresetIdSchema = z.enum(INDUSTRY_PRESET_IDS);

export function isReservedSyntheticSeedKey(rawKey: unknown): boolean {
  return /^(?:WO|DEMO)-10[1-5]$/i.test(String(rawKey ?? '').trim());
}

function parseStrictSqlNumber(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new Error('Non-finite numeric value in SQL column');
    }
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw === 'bigint') {
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      throw new Error('BigInt out of finite range in SQL column');
    }
    return num;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new Error('Empty numeric string in SQL column');
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid numeric string "${raw}" in SQL column`);
    }
    return Object.is(parsed, -0) ? 0 : parsed;
  }
  throw new Error(`Unsupported SQL numeric type: ${typeof raw}`);
}

function parseStrictSqlBoolean(raw: unknown): boolean {
  if (typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
    throw new Error(`Invalid numeric boolean flag ${String(raw)} in SQL column`);
  }
  if (typeof raw === 'bigint') {
    if (raw === 1n) return true;
    if (raw === 0n) return false;
    throw new Error(`Invalid bigint boolean flag ${String(raw)} in SQL column`);
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    throw new Error(`Invalid string boolean flag "${raw}" in SQL column`);
  }
  throw new Error(`Unsupported SQL boolean type: ${typeof raw}`);
}

export const finiteNumberFromSqlSchema = z.unknown().transform((val, ctx) => {
  try {
    return parseStrictSqlNumber(val);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'Invalid SQL numeric value',
    });
    return z.NEVER;
  }
});

export const booleanFromSqlSchema = z.unknown().transform((val, ctx) => {
  try {
    return parseStrictSqlBoolean(val);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'Invalid SQL boolean value',
    });
    return z.NEVER;
  }
});

export function finNumberFromSql(value: unknown): number {
  return finiteNumberFromSqlSchema.parse(value);
}

export function boolFromSql(value: unknown): boolean {
  return booleanFromSqlSchema.parse(value);
}

const nullableStringSchema = z
  .unknown()
  .transform((val): string | null => {
    if (val === null || val === undefined) {
      return null;
    }
    const str = String(val).trim();
    return str.length === 0 ? null : str;
  });

const nonEmptyStringSchema = z.string().trim().min(1);

const stringArrayFromSqlSchema = z.unknown().transform((val, ctx): string[] => {
  if (Array.isArray(val)) {
    return val
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0);
  }
  if (val === null || val === undefined) {
    return [];
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length === 0) {
      return [];
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Expected JSON array in SQL column',
          });
          return z.NEVER;
        }
        return parsed
          .map((item) => String(item).trim())
          .filter((item) => item.length > 0);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Malformed JSON array in SQL column',
        });
        return z.NEVER;
      }
    }
    return trimmed
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'Unsupported SQL array column value',
  });
  return z.NEVER;
});

const reasonArrayFromSqlSchema = stringArrayFromSqlSchema.pipe(
  z.array(interlockReasonCodeSchema)
);

const sopEnvelopeParsedSchema = z.object({
  envelopeId: nonEmptyStringSchema,
  siteCode: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  industryPreset: industryPresetIdSchema,
  sopVersion: finiteNumberFromSqlSchema,
  maxCurrentMa: finiteNumberFromSqlSchema,
  minVoltageMv: finiteNumberFromSqlSchema,
  maxVoltageMv: finiteNumberFromSqlSchema,
  minTempCentiC: finiteNumberFromSqlSchema,
  maxTempCentiC: finiteNumberFromSqlSchema,
  tempToleranceFloorCentiC: finiteNumberFromSqlSchema,
  sensorTolerancePct: finiteNumberFromSqlSchema,
  cooldownMs: finiteNumberFromSqlSchema,
  requiredIsolations: stringArrayFromSqlSchema,
  ownerTeamAri: z.string(),
  confluencePageId: nullableStringSchema,
  updatedAtUtc: finiteNumberFromSqlSchema,
});

const sopRevisionParsedSchema = z.object({
  revisionId: nonEmptyStringSchema,
  envelopeId: nonEmptyStringSchema,
  sopVersion: finiteNumberFromSqlSchema,
  maxCurrentMa: finiteNumberFromSqlSchema,
  changeReason: z.string(),
  changedBy: nonEmptyStringSchema,
  sourceMode: nonEmptyStringSchema,
  createdAtUtc: finiteNumberFromSqlSchema,
});

const equipmentAssetParsedSchema = z.object({
  assetId: nonEmptyStringSchema,
  envelopeId: nonEmptyStringSchema,
  assetName: nonEmptyStringSchema,
  assetRole: nonEmptyStringSchema,
  isIsolated: booleanFromSqlSchema,
  lotoLockActive: booleanFromSqlSchema,
  lotoHolderWo: nullableStringSchema,
  lotoStartUtc: finiteNumberFromSqlSchema,
  lotoEndUtc: finiteNumberFromSqlSchema,
  calibrationCertId: z.string(),
  calibrationExpiresAtUtc: finiteNumberFromSqlSchema,
  updatedAtUtc: finiteNumberFromSqlSchema,
});

const workOrderInterlockParsedSchema = z.object({
  workOrderId: nonEmptyStringSchema,
  issueKey: nonEmptyStringSchema,
  envelopeId: nonEmptyStringSchema,
  summary: z.string(),
  boundSopVersion: finiteNumberFromSqlSchema,
  plannedCurrentMa: finiteNumberFromSqlSchema,
  plannedVoltageMv: finiteNumberFromSqlSchema,
  plannedTempCentiC: finiteNumberFromSqlSchema,
  windowStartUtc: finiteNumberFromSqlSchema,
  windowEndUtc: finiteNumberFromSqlSchema,
  holdsLotoLock: booleanFromSqlSchema,
  isVirtual: booleanFromSqlSchema,
  untrustedNotes: z.string(),
  verdict: safetyVerdictSchema,
  reasons: reasonArrayFromSqlSchema,
  permitCertId: nullableStringSchema,
  permitSha256: nullableStringSchema,
  lastEventDigest: nullableStringSchema,
  updatedAtUtc: finiteNumberFromSqlSchema,
});

const interlockEventParsedSchema = z.object({
  eventId: nonEmptyStringSchema,
  issueKey: nonEmptyStringSchema,
  envelopeId: nonEmptyStringSchema,
  eventType: nonEmptyStringSchema,
  verdict: safetyVerdictSchema,
  semanticDigest: nonEmptyStringSchema,
  detailJson: z.string(),
  createdAtUtc: finiteNumberFromSqlSchema,
});

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Expected SQL row object for ${label}`);
  }
  return raw as Record<string, unknown>;
}

export function mapSopEnvelopeRow(raw: unknown): SopEnvelope {
  const row = asRecord(raw, 'SopEnvelope');
  return sopEnvelopeParsedSchema.parse({
    envelopeId: row.envelopeId ?? row.envelope_id ?? row.id,
    siteCode: row.siteCode ?? row.site_code ?? 'SITE-DEFAULT',
    title: row.title ?? row.name,
    industryPreset:
      row.industryPreset ?? row.industry_preset ?? row.preset_id ?? 'CUSTOM',
    sopVersion: row.sopVersion ?? row.sop_version ?? 1,
    maxCurrentMa: row.maxCurrentMa ?? row.max_current_ma,
    minVoltageMv: row.minVoltageMv ?? row.min_voltage_mv,
    maxVoltageMv: row.maxVoltageMv ?? row.max_voltage_mv,
    minTempCentiC: row.minTempCentiC ?? row.min_temp_centi_c,
    maxTempCentiC: row.maxTempCentiC ?? row.max_temp_centi_c,
    tempToleranceFloorCentiC:
      row.tempToleranceFloorCentiC ?? row.temp_tolerance_floor_centi_c ?? 100,
    sensorTolerancePct:
      row.sensorTolerancePct ?? row.sensor_tolerance_pct ?? 0,
    cooldownMs: row.cooldownMs ?? row.cooldown_ms ?? 0,
    requiredIsolations:
      row.requiredIsolations ??
      row.required_isolations ??
      row.required_isolations_json ??
      [],
    ownerTeamAri: String(row.ownerTeamAri ?? row.owner_team_ari ?? ''),
    confluencePageId:
      row.confluencePageId ?? row.confluence_page_id ?? null,
    updatedAtUtc: row.updatedAtUtc ?? row.updated_at_utc ?? row.updated_at ?? 0,
  });
}

export function mapSopRevisionRow(raw: unknown): SopRevision {
  const row = asRecord(raw, 'SopRevision');
  return sopRevisionParsedSchema.parse({
    revisionId: row.revisionId ?? row.revision_id ?? row.id,
    envelopeId: row.envelopeId ?? row.envelope_id,
    sopVersion: row.sopVersion ?? row.sop_version,
    maxCurrentMa: row.maxCurrentMa ?? row.max_current_ma,
    changeReason: String(row.changeReason ?? row.change_reason ?? ''),
    changedBy: String(row.changedBy ?? row.changed_by ?? 'system'),
    sourceMode: String(
      row.sourceMode ?? row.source_mode ?? 'NATIVE_FORGE_SQL_REGISTRY'
    ),
    createdAtUtc: row.createdAtUtc ?? row.created_at_utc ?? row.created_at ?? 0,
  });
}

export function mapEquipmentAssetRow(raw: unknown): EquipmentAsset {
  const row = asRecord(raw, 'EquipmentAsset');
  return equipmentAssetParsedSchema.parse({
    assetId: row.assetId ?? row.asset_id ?? row.id,
    envelopeId: row.envelopeId ?? row.envelope_id,
    assetName: row.assetName ?? row.asset_name ?? row.name,
    assetRole: row.assetRole ?? row.asset_role ?? row.role ?? 'BREAKER',
    isIsolated: row.isIsolated ?? row.is_isolated ?? 0,
    lotoLockActive: row.lotoLockActive ?? row.loto_lock_active ?? 0,
    lotoHolderWo: row.lotoHolderWo ?? row.loto_holder_wo ?? null,
    lotoStartUtc: row.lotoStartUtc ?? row.loto_start_utc ?? 0,
    lotoEndUtc: row.lotoEndUtc ?? row.loto_end_utc ?? 0,
    calibrationCertId: String(
      row.calibrationCertId ?? row.calibration_cert_id ?? ''
    ),
    calibrationExpiresAtUtc:
      row.calibrationExpiresAtUtc ?? row.calibration_expires_at_utc ?? 0,
    updatedAtUtc: row.updatedAtUtc ?? row.updated_at_utc ?? row.updated_at ?? 0,
  });
}

export function mapWorkOrderInterlockRow(raw: unknown): WorkOrderInterlock {
  const row = asRecord(raw, 'WorkOrderInterlock');
  const issueKeyRaw = row.issueKey ?? row.issue_key;
  return workOrderInterlockParsedSchema.parse({
    workOrderId: row.workOrderId ?? row.work_order_id ?? row.id ?? issueKeyRaw,
    issueKey: issueKeyRaw,
    envelopeId: row.envelopeId ?? row.envelope_id,
    summary: String(row.summary ?? ''),
    boundSopVersion: row.boundSopVersion ?? row.bound_sop_version ?? 1,
    plannedCurrentMa: row.plannedCurrentMa ?? row.planned_current_ma,
    plannedVoltageMv: row.plannedVoltageMv ?? row.planned_voltage_mv,
    plannedTempCentiC: row.plannedTempCentiC ?? row.planned_temp_centi_c,
    windowStartUtc: row.windowStartUtc ?? row.window_start_utc,
    windowEndUtc: row.windowEndUtc ?? row.window_end_utc,
    holdsLotoLock: row.holdsLotoLock ?? row.holds_loto_lock ?? 0,
    isVirtual: row.isVirtual ?? row.is_virtual ?? 0,
    untrustedNotes: String(row.untrustedNotes ?? row.untrusted_notes ?? ''),
    verdict: row.verdict ?? 'INTERLOCK_TRIPPED',
    reasons: row.reasons ?? row.reasons_json ?? [],
    permitCertId: row.permitCertId ?? row.permit_cert_id ?? null,
    permitSha256: row.permitSha256 ?? row.permit_sha256 ?? null,
    lastEventDigest: row.lastEventDigest ?? row.last_event_digest ?? null,
    updatedAtUtc: row.updatedAtUtc ?? row.updated_at_utc ?? row.updated_at ?? 0,
  });
}

export function mapInterlockEventRow(raw: unknown): InterlockEvent {
  const row = asRecord(raw, 'InterlockEvent');
  const rawDetail = row.detailJson ?? row.detail_json ?? '{}';
  const detailJson =
    typeof rawDetail === 'string' ? rawDetail : JSON.stringify(rawDetail);
  return interlockEventParsedSchema.parse({
    eventId: row.eventId ?? row.event_id ?? row.id,
    issueKey: row.issueKey ?? row.issue_key,
    envelopeId: row.envelopeId ?? row.envelope_id,
    eventType: row.eventType ?? row.event_type,
    verdict: row.verdict,
    semanticDigest: row.semanticDigest ?? row.semantic_digest,
    detailJson,
    createdAtUtc: row.createdAtUtc ?? row.created_at_utc ?? row.created_at ?? 0,
  });
}
