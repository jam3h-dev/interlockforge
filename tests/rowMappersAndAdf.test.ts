import { describe, expect, it } from 'vitest';
import { evaluateWorkOrderInterlock } from '../src/engine/interlockEngine';
import {
  AUTO_GUARD_MARKER,
  buildCrisisSeedDescriptionAdf,
  buildInterlockViolationAdf,
  buildPermitToWorkCertificateAdf,
  hasEmptyAdfTextNode,
  sanitizeAdfText,
} from '../src/jira/adfBuilder';
import {
  buildPresetBundle,
  FIXED_SCENARIO_BASE_UTC,
  PRESET_SCENARIO_LIST,
} from '../src/engine/seedScenario';
import {
  boolFromSql,
  finNumberFromSql,
  mapEquipmentAssetRow,
  mapInterlockEventRow,
  mapSopEnvelopeRow,
  mapSopRevisionRow,
  mapWorkOrderInterlockRow,
} from '../src/sql/rowMappers';

describe('TiDB String-Coercion Row Mappers & Sanitized ADF v1 Builder', () => {
  const rawEnvelopeRow = {
    envelope_id: 'ENV-SUB-B04',
    site_code: 'SUB-BAY-B04',
    title: '22kV Substation Bay B-04',
    industry_preset: 'SUBSTATION_22KV',
    sop_version: '1',
    max_current_ma: '280000.0000',
    min_voltage_mv: '20500000.0000',
    max_voltage_mv: '23500000.0000',
    min_temp_centi_c: '-2000.0000',
    max_temp_centi_c: '6500.0000',
    temp_tolerance_floor_centi_c: '100.0000',
    sensor_tolerance_pct: '2.0000',
    cooldown_ms: '900000',
    required_isolations_json: '["ASSET-CB-204","ASSET-ES-204"]',
    owner_team_ari: 'ari:cloud:identity::team/substation-ot-safety-b04',
    confluence_page_id: 'CONF-SOP-BAY-B04',
    updated_at_utc: '1797400000000',
  };

  const rawAssets = [
    {
      asset_id: 'ASSET-CB-204',
      envelope_id: 'ENV-SUB-B04',
      asset_name: '22kV Vacuum Circuit Breaker CB-204',
      asset_role: 'BREAKER',
      is_isolated: 1,
      loto_lock_active: 1,
      loto_holder_wo: 'WO-101',
      loto_start_utc: '1797400000000',
      loto_end_utc: '1797407200000',
      calibration_cert_id: 'CAL-2026-CB204',
      calibration_expires_at_utc: '1799992000000',
      updated_at_utc: '1797400000000',
    },
    {
      asset_id: 'ASSET-ES-204',
      envelope_id: 'ENV-SUB-B04',
      asset_name: 'Busbar Earth Switch ES-204',
      asset_role: 'EARTH_SWITCH',
      is_isolated: '1',
      loto_lock_active: 0,
      loto_holder_wo: null,
      loto_start_utc: '0',
      loto_end_utc: '0',
      calibration_cert_id: 'CAL-2026-ES204',
      calibration_expires_at_utc: '1799992000000',
      updated_at_utc: '1797400000000',
    },
  ];

  it('coerces TiDB DECIMAL(18,4) and BIGINT strings to finite JS numbers via finNumberFromSql', () => {
    expect(finNumberFromSql('280000.0000')).toBe(280_000);
    expect(finNumberFromSql('90000.0000')).toBe(90_000);
    expect(finNumberFromSql('-2500.0000')).toBe(-2500);
    expect(finNumberFromSql('1797400000000')).toBe(1_797_400_000_000);
    expect(finNumberFromSql(1_797_400_000_000n)).toBe(1_797_400_000_000);
    expect(Object.is(finNumberFromSql('-0.0000'), -0)).toBe(false);
  });

  it('rejects empty, whitespace, NaN, Infinity, null, and boolean values in finNumberFromSql', () => {
    expect(() => finNumberFromSql('')).toThrow();
    expect(() => finNumberFromSql('   ')).toThrow();
    expect(() => finNumberFromSql('NaN')).toThrow();
    expect(() => finNumberFromSql('Infinity')).toThrow();
    expect(() => finNumberFromSql(Number.NaN)).toThrow();
    expect(() => finNumberFromSql(null)).toThrow();
    expect(() => finNumberFromSql(undefined)).toThrow();
    expect(() => finNumberFromSql(true)).toThrow();
  });

  it('coerces TiDB TINYINT (0/1, "0"/"1", 0n/1n, true/false) to strict booleans via boolFromSql', () => {
    expect(boolFromSql(1)).toBe(true);
    expect(boolFromSql(0)).toBe(false);
    expect(boolFromSql('1')).toBe(true);
    expect(boolFromSql('0')).toBe(false);
    expect(boolFromSql('TRUE')).toBe(true);
    expect(boolFromSql('false')).toBe(false);
    expect(boolFromSql(1n)).toBe(true);
    expect(boolFromSql(0n)).toBe(false);
    expect(boolFromSql(true)).toBe(true);
    expect(boolFromSql(false)).toBe(false);
  });

  it('rejects invalid numeric or string flags in boolFromSql', () => {
    expect(() => boolFromSql(2)).toThrow();
    expect(() => boolFromSql(-1)).toThrow();
    expect(() => boolFromSql('yes')).toThrow();
    expect(() => boolFromSql(null)).toThrow();
  });

  it('prevents JS lexicographic string comparison bug ("90000.0000" > "280000.0000") end-to-end through interlockEngine', () => {
    // Raw JS string comparison bug proof:
    expect('90000.0000' > '280000.0000').toBe(true);

    const envelope = mapSopEnvelopeRow(rawEnvelopeRow);
    const assets = rawAssets.map(mapEquipmentAssetRow);
    const safe90AmpWo = mapWorkOrderInterlockRow({
      work_order_id: 'WO-LEX-90A',
      issue_key: 'WO-90A',
      envelope_id: 'ENV-SUB-B04',
      summary: '90.0 A feeder check after LOTO cooldown',
      bound_sop_version: '1',
      planned_current_ma: '90000.0000',
      planned_voltage_mv: '22000000.0000',
      planned_temp_centi_c: '3500.0000',
      window_start_utc: '1797409000000', // T0 + 2.5h (clears T0+2h + 900000ms cooldown)
      window_end_utc: '1797416200000',
      holds_loto_lock: 0,
      is_virtual: 1,
      untrusted_notes: '',
      verdict: 'CLEAR_TO_ENERGIZE',
      reasons_json: '[]',
      updated_at_utc: '1797400000000',
    });

    expect(typeof safe90AmpWo.plannedCurrentMa).toBe('number');
    expect(typeof envelope.maxCurrentMa).toBe('number');
    expect(safe90AmpWo.plannedCurrentMa < envelope.maxCurrentMa).toBe(true);

    const result = evaluateWorkOrderInterlock({
      workOrder: safe90AmpWo,
      envelope,
      assets,
      evaluationTimeUtc: 1_797_400_000_000,
    });
    expect(result.verdict).toBe('CLEAR_TO_ENERGIZE');
    expect(result.reasons).toHaveLength(0);
  });

  it('prevents JS string concatenation bug on temporal BIGINT + cooldownMs ("1797407200000" + 900000)', () => {
    const envelope = mapSopEnvelopeRow(rawEnvelopeRow);
    const assets = rawAssets.map(mapEquipmentAssetRow);

    expect(typeof assets[0].lotoEndUtc).toBe('number');
    expect(typeof envelope.cooldownMs).toBe('number');
    expect(assets[0].lotoEndUtc + envelope.cooldownMs).toBe(1_797_408_100_000);
  });

  it('maps SopRevision snake_case and camelCase rows accurately', () => {
    const revSnake = mapSopRevisionRow({
      revision_id: 'REV-1',
      envelope_id: 'ENV-SUB-B04',
      sop_version: '2',
      max_current_ma: '240000.0000',
      change_reason: 'Heatwave derate',
      changed_by: 'chief-engineer',
      source_mode: 'CONFLUENCE_PAGE_SYNC',
      created_at_utc: '1797400060000',
    });
    expect(revSnake.sopVersion).toBe(2);
    expect(revSnake.maxCurrentMa).toBe(240_000);
    expect(revSnake.createdAtUtc).toBe(1_797_400_060_000);

    const revCamel = mapSopRevisionRow(revSnake);
    expect(revCamel).toEqual(revSnake);
  });

  it('maps EquipmentAsset rows with nullable lotoHolderWo and TINYINT flags', () => {
    const asset = mapEquipmentAssetRow(rawAssets[1]);
    expect(asset.assetId).toBe('ASSET-ES-204');
    expect(asset.isIsolated).toBe(true);
    expect(asset.lotoLockActive).toBe(false);
    expect(asset.lotoHolderWo).toBeNull();
  });

  it('maps WorkOrderInterlock rows with JSON reason arrays and nullable PTW fields', () => {
    const wo = mapWorkOrderInterlockRow({
      work_order_id: 'WO-103-ID',
      issue_key: 'WO-103',
      envelope_id: 'ENV-SUB-B04',
      summary: 'Backfeed overload',
      bound_sop_version: '1',
      planned_current_ma: '310000.0000',
      planned_voltage_mv: '22000000.0000',
      planned_temp_centi_c: '4600.0000',
      window_start_utc: '1797403600000',
      window_end_utc: '1797409000000',
      holds_loto_lock: '0',
      is_virtual: '1',
      untrusted_notes: 'test',
      verdict: 'INTERLOCK_TRIPPED',
      reasons_json: '["ENVELOPE_CURRENT_BREACH","ACTIVE_LOTO_COLLISION"]',
      permit_cert_id: '',
      permit_sha256: null,
      last_event_digest: 'abc123',
      updated_at_utc: '1797400000000',
    });

    expect(wo.reasons).toEqual([
      'ENVELOPE_CURRENT_BREACH',
      'ACTIVE_LOTO_COLLISION',
    ]);
    expect(wo.permitCertId).toBeNull();
    expect(wo.permitSha256).toBeNull();
    expect(wo.lastEventDigest).toBe('abc123');
    expect(wo.isVirtual).toBe(true);
  });

  it('maps InterlockEvent rows with either stringified or object detail_json', () => {
    const evt = mapInterlockEventRow({
      event_id: 'EVT-101',
      issue_key: 'WO-103',
      envelope_id: 'ENV-SUB-B04',
      event_type: 'AUTO_ROLLBACK',
      verdict: 'INTERLOCK_TRIPPED',
      semantic_digest: 'deadbeef',
      detail_json: { rolledBackTo: 'On Hold' },
      created_at_utc: '1797400100000',
    });

    expect(evt.eventId).toBe('EVT-101');
    expect(evt.detailJson).toBe('{"rolledBackTo":"On Hold"}');
    expect(evt.createdAtUtc).toBe(1_797_400_100_000);
  });

  it('rejects malformed JSON arrays or unknown reason codes in rowMappers', () => {
    expect(() =>
      mapSopEnvelopeRow({
        ...rawEnvelopeRow,
        required_isolations_json: '[broken-json',
      })
    ).toThrow();

    expect(() =>
      mapWorkOrderInterlockRow({
        work_order_id: 'WO-BAD',
        issue_key: 'WO-BAD',
        envelope_id: 'ENV-SUB-B04',
        planned_current_ma: '1000',
        planned_voltage_mv: '1000',
        planned_temp_centi_c: '1000',
        window_start_utc: '100',
        window_end_utc: '200',
        verdict: 'INTERLOCK_TRIPPED',
        reasons_json: '["NOT_A_REAL_REASON_CODE"]',
      })
    ).toThrow();
  });

  it('sanitizes empty, whitespace-only, NUL-only, null, and undefined strings to "—" in sanitizeAdfText', () => {
    expect(sanitizeAdfText('')).toBe('—');
    expect(sanitizeAdfText('   \t\n  ')).toBe('—');
    expect(sanitizeAdfText('\u0000\u0000')).toBe('—');
    expect(sanitizeAdfText(null)).toBe('—');
    expect(sanitizeAdfText(undefined)).toBe('—');
    expect(sanitizeAdfText('  CB-204  ')).toBe('CB-204');
  });

  it('builds ADF v1 violation tables containing [INTERLOCKFORGE-AUTO-GUARD] and zero empty text nodes even when optional fields are blank', () => {
    const adf = buildInterlockViolationAdf({
      issueKey: '',
      envelopeId: '   ',
      verdict: 'INTERLOCK_TRIPPED',
      violations: [
        {
          code: 'ACTIVE_LOTO_COLLISION',
          severity: 'TRIP',
          message: '',
          conflictingAssetId: '',
        },
      ],
      rollbackApplied: false,
      rollbackNote: '   ',
      promptInjectionDetected: true,
      promptInjectionAuditNote: '',
    });

    expect(adf.version).toBe(1);
    expect(adf.type).toBe('doc');
    expect(JSON.stringify(adf)).toContain(AUTO_GUARD_MARKER);
    expect(hasEmptyAdfTextNode(adf)).toBe(false);
  });

  it('builds ADF v1 violation payload directly from an InterlockEvaluationResult object', () => {
    const envelope = mapSopEnvelopeRow(rawEnvelopeRow);
    const assets = rawAssets.map(mapEquipmentAssetRow);
    const evalRes = evaluateWorkOrderInterlock({
      workOrder: {
        issueKey: 'WO-103',
        envelopeId: envelope.envelopeId,
        boundSopVersion: 1,
        plannedCurrentMa: 310_000,
        plannedVoltageMv: 22_000_000,
        plannedTempCentiC: 4600,
        windowStartUtc: 1_797_403_600_000,
        windowEndUtc: 1_797_409_000_000,
      },
      envelope,
      assets,
      evaluationTimeUtc: 1_797_400_000_000,
    });

    const adf = buildInterlockViolationAdf(evalRes, {
      rollbackApplied: true,
      rollbackTargetStatus: 'Blocked / Hold',
    });

    expect(adf.content[1].type).toBe('table');
    expect(hasEmptyAdfTextNode(adf)).toBe(false);
  });

  it('builds sanitized ADF v1 crisis seed descriptions for both positional and object call styles with zero empty text nodes', () => {
    const draftWo = {
      issueKey: 'WO-105',
      envelopeId: 'ENV-SUB-B04',
      summary: '',
      boundSopVersion: 1,
      plannedCurrentMa: 335_000,
      plannedVoltageMv: 22_000_000,
      plannedTempCentiC: 5200,
      windowStartUtc: 1_797_401_800_000,
      windowEndUtc: 1_797_407_200_000,
      holdsLotoLock: false,
      untrustedNotes: '   ',
    };

    const adfPositional = buildCrisisSeedDescriptionAdf(draftWo, {
      title: '22kV Substation Bay B-04',
    });
    const adfWrapped = buildCrisisSeedDescriptionAdf({
      workOrder: draftWo,
    });

    expect(adfPositional.version).toBe(1);
    expect(hasEmptyAdfTextNode(adfPositional)).toBe(false);
    expect(hasEmptyAdfTextNode(adfWrapped)).toBe(false);
  });

  it('supports comma-separated required_isolations fallback in mapSopEnvelopeRow', () => {
    const mapped = mapSopEnvelopeRow({
      ...rawEnvelopeRow,
      required_isolations_json: undefined,
      required_isolations: 'ASSET-CB-204, ASSET-ES-204 , ',
    });
    expect(mapped.requiredIsolations).toEqual(['ASSET-CB-204', 'ASSET-ES-204']);
  });

  it('defaults tempToleranceFloorCentiC to 100 centi-°C (1.00 °C) when omitted in SQL row', () => {
    const mapped = mapSopEnvelopeRow({
      ...rawEnvelopeRow,
      temp_tolerance_floor_centi_c: undefined,
    });
    expect(mapped.tempToleranceFloorCentiC).toBe(100);
  });

  it('round-trips already-mapped camelCase SopEnvelope objects idempotently', () => {
    const first = mapSopEnvelopeRow(rawEnvelopeRow);
    const second = mapSopEnvelopeRow(first);
    expect(second).toEqual(first);
  });

  it('round-trips already-mapped camelCase WorkOrderInterlock objects idempotently', () => {
    const first = mapWorkOrderInterlockRow({
      workOrderId: 'WO-101',
      issueKey: 'WO-101',
      envelopeId: 'ENV-SUB-B04',
      summary: 'Round-trip check',
      boundSopVersion: 1,
      plannedCurrentMa: 180_000,
      plannedVoltageMv: 22_000_000,
      plannedTempCentiC: 3500,
      windowStartUtc: 1_797_400_000_000,
      windowEndUtc: 1_797_407_200_000,
      holdsLotoLock: true,
      isVirtual: false,
      untrustedNotes: 'Clean',
      verdict: 'CLEAR_TO_ENERGIZE',
      reasons: [],
      permitCertId: 'PTW-2026-ABCDEF12',
      permitSha256: 'a'.repeat(64),
      lastEventDigest: 'b'.repeat(64),
      updatedAtUtc: 1_797_400_000_000,
    });
    expect(mapWorkOrderInterlockRow(first)).toEqual(first);
  });

  it('validates all 10 canonical InterlockReasonCode values in mapWorkOrderInterlockRow', () => {
    const allCodes = [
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
    ];
    const mapped = mapWorkOrderInterlockRow({
      work_order_id: 'WO-ALL-CODES',
      issue_key: 'WO-ALL',
      envelope_id: 'ENV-SUB-B04',
      planned_current_ma: '1000',
      planned_voltage_mv: '1000',
      planned_temp_centi_c: '1000',
      window_start_utc: '100',
      window_end_utc: '200',
      verdict: 'INTERLOCK_TRIPPED',
      reasons_json: JSON.stringify(allCodes),
    });
    expect(mapped.reasons).toHaveLength(10);
  });

  it('validates all 4 IndustryPresetId values in mapSopEnvelopeRow', () => {
    const presets = [
      'SUBSTATION_22KV',
      'MEGAWATT_EV_1MW',
      'PHARMA_AUTOCLAVE',
      'CUSTOM',
    ] as const;
    for (const preset of presets) {
      const mapped = mapSopEnvelopeRow({
        ...rawEnvelopeRow,
        industry_preset: preset,
      });
      expect(mapped.industryPreset).toBe(preset);
    }
  });

  it('rejects non-object primitives or arrays passed to rowMappers', () => {
    expect(() => mapSopEnvelopeRow(null)).toThrow();
    expect(() => mapSopRevisionRow([])).toThrow();
    expect(() => mapEquipmentAssetRow('not-a-row')).toThrow();
    expect(() => mapWorkOrderInterlockRow(42)).toThrow();
    expect(() => mapInterlockEventRow(undefined)).toThrow();
  });

  it('strips embedded NUL bytes inside non-empty ADF text strings cleanly', () => {
    expect(sanitizeAdfText('Relay\u0000 SEL-204')).toBe('Relay SEL-204');
  });

  it('builds valid ADF v1 violation table from reasons list when detailed violations array is omitted', () => {
    const adf = buildInterlockViolationAdf({
      issueKey: 'WO-104',
      envelopeId: 'ENV-SUB-B04',
      verdict: 'HOLD_CALIBRATION',
      reasons: ['CALIBRATION_EXPIRED'],
    });
    expect(hasEmptyAdfTextNode(adf)).toBe(false);
    expect(JSON.stringify(adf)).toContain('CALIBRATION_EXPIRED');
  });

  it('builds valid ADF v1 fallback violation row when both violations and reasons are empty', () => {
    const adf = buildInterlockViolationAdf({
      issueKey: 'WO-999',
      verdict: 'INTERLOCK_TRIPPED',
    });
    expect(hasEmptyAdfTextNode(adf)).toBe(false);
    expect(adf.content).toHaveLength(2);
  });

  it('builds sanitized ADF v1 Permit-to-Work certificate comments with AUTO_GUARD_MARKER, human Amps, and SHA-256', () => {
    const sha = '4ab4bbff7069dbcd12749c7c09ab2d84ea555288dee5ff1258546365b915c0c1';
    const doc = buildPermitToWorkCertificateAdf({
      issueKey: 'GRID-103',
      permitNumber: 'PTW-2026-4AB4BBFF',
      certificateSha256: sha,
      envelopeId: 'ENV-SUB-B04',
      sopTitle: '22kV Substation Bay B-04',
      sopVersion: 2,
      requestedLoadMa: 225_882,
      maxCurrentMa: 240_000,
      evaluatedAtUtc: FIXED_SCENARIO_BASE_UTC,
    });

    const serialized = JSON.stringify(doc);
    expect(doc.version).toBe(1);
    expect(doc.type).toBe('doc');
    expect(hasEmptyAdfTextNode(doc)).toBe(false);
    expect(serialized).toContain(AUTO_GUARD_MARKER);
    expect(serialized).toContain('PTW-2026-4AB4BBFF');
    expect(serialized).toContain(sha);
    expect(serialized).toContain('225.9 A (225882 mA)');
    expect(serialized).toContain('240.0 A (240000 mA)');
    expect(serialized).toContain('SOP v2');
    expect(serialized).toContain(new Date(FIXED_SCENARIO_BASE_UTC).toISOString());
  });

  it('sanitizes empty strings and non-finite numbers in buildPermitToWorkCertificateAdf with zero empty text nodes', () => {
    const doc = buildPermitToWorkCertificateAdf({
      issueKey: '',
      permitNumber: '   ',
      certificateSha256: '',
      envelopeId: '',
      sopTitle: '   ',
      sopVersion: Number.NaN,
      requestedLoadMa: Number.NaN,
      maxCurrentMa: Number.POSITIVE_INFINITY,
      evaluatedAtUtc: Number.NaN,
    });

    expect(doc.version).toBe(1);
    expect(hasEmptyAdfTextNode(doc)).toBe(false);
    expect(JSON.stringify(doc)).toContain(AUTO_GUARD_MARKER);
  });

  it('sets default confluencePageId to null across all 3 built-in industry presets', () => {
    for (const meta of PRESET_SCENARIO_LIST) {
      const bundle = buildPresetBundle(meta.presetId, FIXED_SCENARIO_BASE_UTC);
      expect(bundle.envelope.confluencePageId).toBeNull();
    }
  });
});

