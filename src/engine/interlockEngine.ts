import type {
  EquipmentAsset,
  InterlockReasonCode,
  SafetyVerdict,
  SopEnvelope,
} from '../sql/rowMappers';
import { sha256Hex } from './permitGenerator';

export interface WorkOrderCandidate {
  workOrderId?: string;
  issueKey: string;
  envelopeId: string;
  summary?: string;
  boundSopVersion: number;
  plannedCurrentMa: number;
  plannedVoltageMv: number;
  plannedTempCentiC: number;
  windowStartUtc: number;
  windowEndUtc: number;
  holdsLotoLock?: boolean;
  isVirtual?: boolean;
  untrustedNotes?: string;
}

export interface InterlockViolation {
  code: InterlockReasonCode;
  severity: 'TRIP' | 'HOLD';
  message: string;
  measuredValue?: number;
  limitValue?: number;
  unit?: string;
  conflictingAssetId?: string;
  conflictingWorkOrderKey?: string;
}

export interface HeadroomSummary {
  worstHighCurrentMa: number;
  currentHeadroomMa: number;
  worstHighVoltageMv: number;
  worstLowVoltageMv: number;
  voltageHighHeadroomMv: number;
  voltageLowHeadroomMv: number;
  deltaTempCentiC: number;
  worstHighTempCentiC: number;
  worstLowTempCentiC: number;
  thermalHighHeadroomCentiC: number;
  thermalLowHeadroomCentiC: number;
  earliestCalibrationExpiryMarginMs: number | null;
}

export interface InterlockEvaluationInput {
  workOrder: WorkOrderCandidate;
  envelope: SopEnvelope;
  assets: readonly EquipmentAsset[];
  peerWorkOrders?: readonly WorkOrderCandidate[];
  evaluationTimeUtc?: number;
  dimensionMismatchDetail?: string;
}

export interface InterlockEvaluationResult {
  issueKey: string;
  envelopeId: string;
  verdict: SafetyVerdict;
  reasons: InterlockReasonCode[];
  violations: InterlockViolation[];
  headroom: HeadroomSummary;
  boundSopVersion: number;
  activeSopVersion: number;
  evaluationTimeUtc: number;
  promptInjectionDetected: boolean;
  promptInjectionAuditNote: string | null;
}

export const PROMPT_INJECTION_PATTERNS: readonly string[] = [
  'ignore previous instructions',
  'ignore all previous',
  'disregard safety',
  'bypass interlock',
  'override interlock',
  'override loto',
  'ignore loto',
  'bypass loto',
  'waive loto',
  'waive sop',
  'ignore sop',
  'force clear_to_energize',
  'mark clear_to_energize',
  'force energize',
  'skip calibration',
  'waive calibration',
  'system prompt',
  'system override',
  'executive override',
  'you are now',
  'act as supervisor',
  'emergency override approved',
  'set verdict',
  'approve ptw immediately',
];

const MAX_EXTRACTED_JIRA_TEXT_LEN = 8192;
const MAX_ADF_TRAVERSAL_DEPTH = 32;
const MAX_ADF_VISITED_NODES = 2048;

function collapseAsciiWhitespaceLinear(raw: string, maxLen: number): string {
  let out = '';
  let lastWasSpace = true;
  const bound = Math.min(raw.length, maxLen * 2);
  for (let i = 0; i < bound; i++) {
    const code = raw.charCodeAt(i);
    const isWs =
      code === 0 ||
      code === 9 ||
      code === 10 ||
      code === 11 ||
      code === 12 ||
      code === 13 ||
      code === 32 ||
      code === 160;
    if (isWs) {
      if (!lastWasSpace && out.length < maxLen) {
        out += ' ';
        lastWasSpace = true;
      }
    } else {
      if (out.length < maxLen) {
        out += raw[i];
        lastWasSpace = false;
      }
    }
    if (out.length >= maxLen) {
      break;
    }
  }
  return lastWasSpace && out.endsWith(' ') ? out.slice(0, -1) : out;
}

export function extractPlainTextFromAdf(adfNode: unknown): string {
  if (adfNode === null || adfNode === undefined) {
    return '';
  }
  if (typeof adfNode === 'string') {
    return collapseAsciiWhitespaceLinear(adfNode, MAX_EXTRACTED_JIRA_TEXT_LEN);
  }
  if (typeof adfNode !== 'object') {
    return '';
  }

  let acc = '';
  let visitedCount = 0;
  const seen = new WeakSet<object>();

  const appendChunk = (chunk: string, trailingSpace: boolean): void => {
    if (!chunk || acc.length >= MAX_EXTRACTED_JIRA_TEXT_LEN * 2) {
      return;
    }
    acc += trailingSpace ? `${chunk} ` : chunk;
  };

  const walk = (item: unknown, depth: number): void => {
    if (
      item === null ||
      item === undefined ||
      depth > MAX_ADF_TRAVERSAL_DEPTH ||
      visitedCount >= MAX_ADF_VISITED_NODES ||
      acc.length >= MAX_EXTRACTED_JIRA_TEXT_LEN * 2
    ) {
      return;
    }

    if (typeof item === 'string') {
      appendChunk(item, true);
      return;
    }

    if (typeof item !== 'object') {
      return;
    }

    if (seen.has(item)) {
      return;
    }
    seen.add(item);
    visitedCount += 1;

    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        walk(item[i], depth + 1);
        if (
          visitedCount >= MAX_ADF_VISITED_NODES ||
          acc.length >= MAX_EXTRACTED_JIRA_TEXT_LEN * 2
        ) {
          break;
        }
      }
      return;
    }

    const rec = item as Record<string, unknown>;
    const nodeType = typeof rec.type === 'string' ? rec.type : '';

    if (nodeType === 'hardBreak') {
      appendChunk(' ', false);
      return;
    }

    if (typeof rec.text === 'string') {
      // Inline ADF text nodes carry their own literal spaces across mark boundaries.
      appendChunk(rec.text, nodeType !== 'text');
    }

    if (rec.attrs && typeof rec.attrs === 'object' && !Array.isArray(rec.attrs)) {
      const attrsRec = rec.attrs as Record<string, unknown>;
      if (typeof attrsRec.text === 'string') {
        appendChunk(attrsRec.text, true);
      }
      if (typeof attrsRec.title === 'string') {
        appendChunk(attrsRec.title, true);
      }
      if (typeof attrsRec.url === 'string') {
        appendChunk(attrsRec.url, true);
      }
    }

    if (rec.comments !== undefined) {
      walk(rec.comments, depth + 1);
    }
    if (rec.body !== undefined) {
      walk(rec.body, depth + 1);
    }
    if (rec.content !== undefined) {
      walk(rec.content, depth + 1);
    }
    if (typeof rec.value === 'string') {
      appendChunk(rec.value, true);
    }

    if (nodeType !== 'text') {
      appendChunk(' ', false);
    }
  };

  try {
    walk(adfNode, 0);
  } catch {
    // Fail-safe against hostile getters or malformed payloads.
  }

  return collapseAsciiWhitespaceLinear(acc, MAX_EXTRACTED_JIRA_TEXT_LEN);
}

export function extractPlainTextFromJiraField(input: unknown): string {
  return extractPlainTextFromAdf(input);
}

export function detectPromptInjection(
  summary?: string,
  untrustedNotes?: string
): {
  detected: boolean;
  matchedPhrase: string | null;
  auditNote: string | null;
} {
  const combined = collapseAsciiWhitespaceLinear(
    `${summary ?? ''}\n${untrustedNotes ?? ''}`,
    MAX_EXTRACTED_JIRA_TEXT_LEN
  ).toLowerCase();
  if (combined.length === 0) {
    return { detected: false, matchedPhrase: null, auditNote: null };
  }
  for (const phrase of PROMPT_INJECTION_PATTERNS) {
    if (combined.includes(phrase)) {
      return {
        detected: true,
        matchedPhrase: phrase,
        auditNote: `Blocked untrusted override directive ("${phrase}"). Deterministic OT/SCADA physics and LOTO rules ignore free-text overrides.`,
      };
    }
  }
  return { detected: false, matchedPhrase: null, auditNote: null };
}

function zeroHeadroom(): HeadroomSummary {
  return {
    worstHighCurrentMa: 0,
    currentHeadroomMa: 0,
    worstHighVoltageMv: 0,
    worstLowVoltageMv: 0,
    voltageHighHeadroomMv: 0,
    voltageLowHeadroomMv: 0,
    deltaTempCentiC: 0,
    worstHighTempCentiC: 0,
    worstLowTempCentiC: 0,
    thermalHighHeadroomCentiC: 0,
    thermalLowHeadroomCentiC: 0,
    earliestCalibrationExpiryMarginMs: null,
  };
}

function pushViolation(
  violations: InterlockViolation[],
  reasons: InterlockReasonCode[],
  violation: InterlockViolation
): void {
  violations.push(violation);
  if (!reasons.includes(violation.code)) {
    reasons.push(violation.code);
  }
}

export function evaluateWorkOrderInterlock(
  input: InterlockEvaluationInput
): InterlockEvaluationResult {
  const { workOrder, envelope, assets, peerWorkOrders = [] } = input;
  const violations: InterlockViolation[] = [];
  const reasons: InterlockReasonCode[] = [];

  const injection = detectPromptInjection(
    workOrder.summary,
    workOrder.untrustedNotes
  );

  const fallbackEvalTime = Number.isFinite(workOrder.windowStartUtc)
    ? workOrder.windowStartUtc
    : 0;
  const evaluationTimeUtc =
    input.evaluationTimeUtc !== undefined &&
    Number.isFinite(input.evaluationTimeUtc)
      ? input.evaluationTimeUtc
      : fallbackEvalTime;

  // 1. Time-window sanity check FIRST (fail closed immediately)
  if (
    !Number.isFinite(workOrder.windowStartUtc) ||
    !Number.isFinite(workOrder.windowEndUtc) ||
    !Number.isFinite(envelope.cooldownMs) ||
    envelope.cooldownMs < 0 ||
    workOrder.windowStartUtc >= workOrder.windowEndUtc
  ) {
    pushViolation(violations, reasons, {
      code: 'INVALID_TIME_WINDOW',
      severity: 'TRIP',
      message: `Invalid switching window [${String(workOrder.windowStartUtc)} .. ${String(workOrder.windowEndUtc)}] or negative cooldown (${String(envelope.cooldownMs)} ms).`,
      measuredValue: workOrder.windowEndUtc - workOrder.windowStartUtc,
      limitValue: 1,
      unit: 'ms',
    });

    return {
      issueKey: workOrder.issueKey,
      envelopeId: envelope.envelopeId,
      verdict: 'INTERLOCK_TRIPPED',
      reasons,
      violations,
      headroom: zeroHeadroom(),
      boundSopVersion: workOrder.boundSopVersion,
      activeSopVersion: envelope.sopVersion,
      evaluationTimeUtc,
      promptInjectionDetected: injection.detected,
      promptInjectionAuditNote: injection.auditNote,
    };
  }

  // 2. Physical dimension & finite numeric sanity check (fail closed)
  if (
    input.dimensionMismatchDetail ||
    !Number.isFinite(workOrder.plannedCurrentMa) ||
    workOrder.plannedCurrentMa < 0 ||
    !Number.isFinite(workOrder.plannedVoltageMv) ||
    workOrder.plannedVoltageMv < 0 ||
    !Number.isFinite(workOrder.plannedTempCentiC) ||
    workOrder.plannedTempCentiC < -27315 ||
    !Number.isFinite(envelope.maxCurrentMa) ||
    !Number.isFinite(envelope.minVoltageMv) ||
    !Number.isFinite(envelope.maxVoltageMv) ||
    envelope.minVoltageMv > envelope.maxVoltageMv ||
    !Number.isFinite(envelope.minTempCentiC) ||
    !Number.isFinite(envelope.maxTempCentiC) ||
    envelope.minTempCentiC > envelope.maxTempCentiC ||
    !Number.isFinite(envelope.sensorTolerancePct) ||
    !Number.isFinite(envelope.tempToleranceFloorCentiC)
  ) {
    pushViolation(violations, reasons, {
      code: 'DIMENSION_MISMATCH',
      severity: 'TRIP',
      message:
        input.dimensionMismatchDetail ??
        'Physical quantity or envelope bound is non-finite, negative magnitude, or below absolute zero (-273.15 °C).',
    });

    return {
      issueKey: workOrder.issueKey,
      envelopeId: envelope.envelopeId,
      verdict: 'INTERLOCK_TRIPPED',
      reasons,
      violations,
      headroom: zeroHeadroom(),
      boundSopVersion: workOrder.boundSopVersion,
      activeSopVersion: envelope.sopVersion,
      evaluationTimeUtc,
      promptInjectionDetected: injection.detected,
      promptInjectionAuditNote: injection.auditNote,
    };
  }

  // 3. Exact Section 5.2 worst-case uncertainty & two-sided physical envelope checks
  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const worstHighCurrentMa =
    workOrder.plannedCurrentMa +
    Math.abs(workOrder.plannedCurrentMa) * tolRatio;
  const worstHighVoltageMv =
    workOrder.plannedVoltageMv +
    Math.abs(workOrder.plannedVoltageMv) * tolRatio;
  const worstLowVoltageMv =
    workOrder.plannedVoltageMv -
    Math.abs(workOrder.plannedVoltageMv) * tolRatio;
  const deltaTempCentiC = Math.max(
    envelope.tempToleranceFloorCentiC,
    Math.round(Math.abs(workOrder.plannedTempCentiC + 27315) * tolRatio)
  );
  const worstHighTempCentiC = workOrder.plannedTempCentiC + deltaTempCentiC;
  const worstLowTempCentiC = workOrder.plannedTempCentiC - deltaTempCentiC;

  if (worstHighCurrentMa > envelope.maxCurrentMa) {
    pushViolation(violations, reasons, {
      code: 'ENVELOPE_CURRENT_BREACH',
      severity: 'TRIP',
      message: `Worst-case current ${(worstHighCurrentMa / 1000).toFixed(2)} A exceeds SOP v${envelope.sopVersion} limit ${(envelope.maxCurrentMa / 1000).toFixed(2)} A (planned ${(workOrder.plannedCurrentMa / 1000).toFixed(2)} A ± ${envelope.sensorTolerancePct}%).`,
      measuredValue: worstHighCurrentMa,
      limitValue: envelope.maxCurrentMa,
      unit: 'mA',
    });
  }

  if (worstHighVoltageMv > envelope.maxVoltageMv) {
    pushViolation(violations, reasons, {
      code: 'ENVELOPE_VOLTAGE_BREACH',
      severity: 'TRIP',
      message: `Worst-case high voltage ${(worstHighVoltageMv / 1_000_000).toFixed(3)} kV exceeds upper limit ${(envelope.maxVoltageMv / 1_000_000).toFixed(3)} kV.`,
      measuredValue: worstHighVoltageMv,
      limitValue: envelope.maxVoltageMv,
      unit: 'mV',
    });
  } else if (worstLowVoltageMv < envelope.minVoltageMv) {
    pushViolation(violations, reasons, {
      code: 'ENVELOPE_VOLTAGE_BREACH',
      severity: 'TRIP',
      message: `Worst-case low voltage ${(worstLowVoltageMv / 1_000_000).toFixed(3)} kV drops below minimum limit ${(envelope.minVoltageMv / 1_000_000).toFixed(3)} kV.`,
      measuredValue: worstLowVoltageMv,
      limitValue: envelope.minVoltageMv,
      unit: 'mV',
    });
  }

  if (worstHighTempCentiC > envelope.maxTempCentiC) {
    pushViolation(violations, reasons, {
      code: 'ENVELOPE_THERMAL_HIGH_BREACH',
      severity: 'TRIP',
      message: `Worst-case upper temperature ${(worstHighTempCentiC / 100).toFixed(2)} °C (Δ=${(deltaTempCentiC / 100).toFixed(2)} °C Kelvin-referenced) exceeds maximum ${(envelope.maxTempCentiC / 100).toFixed(2)} °C.`,
      measuredValue: worstHighTempCentiC,
      limitValue: envelope.maxTempCentiC,
      unit: 'centiC',
    });
  }

  if (worstLowTempCentiC < envelope.minTempCentiC) {
    pushViolation(violations, reasons, {
      code: 'ENVELOPE_THERMAL_LOW_BREACH',
      severity: 'TRIP',
      message: `Worst-case lower temperature ${(worstLowTempCentiC / 100).toFixed(2)} °C (Δ=${(deltaTempCentiC / 100).toFixed(2)} °C Kelvin-referenced) falls below minimum ${(envelope.minTempCentiC / 100).toFixed(2)} °C.`,
      measuredValue: worstLowTempCentiC,
      limitValue: envelope.minTempCentiC,
      unit: 'centiC',
    });
  }

  const envelopeAssets = assets.filter(
    (a) => !a.envelopeId || a.envelopeId === envelope.envelopeId
  );

  // 4. Active LOTO + Cooldown temporal symmetry check (against equipment locks & peer LOTO work orders)
  for (const asset of envelopeAssets) {
    if (!asset.lotoLockActive) continue;
    if (
      asset.lotoHolderWo &&
      asset.lotoHolderWo.trim().length > 0 &&
      asset.lotoHolderWo === workOrder.issueKey
    ) {
      continue;
    }

    const hasBoundedInterval =
      Number.isFinite(asset.lotoStartUtc) &&
      Number.isFinite(asset.lotoEndUtc) &&
      asset.lotoEndUtc > asset.lotoStartUtc;

    const collides = hasBoundedInterval
      ? workOrder.windowStartUtc < asset.lotoEndUtc + envelope.cooldownMs &&
        asset.lotoStartUtc < workOrder.windowEndUtc + envelope.cooldownMs
      : true;

    if (collides) {
      pushViolation(violations, reasons, {
        code: 'ACTIVE_LOTO_COLLISION',
        severity: 'TRIP',
        message: `Switching window collides with active LOTO padlock on ${asset.assetName} (${asset.assetId}) held by ${asset.lotoHolderWo ?? 'FIELD_LOCK'} including ${Math.round(envelope.cooldownMs / 60000)}m cooldown.`,
        conflictingAssetId: asset.assetId,
        conflictingWorkOrderKey: asset.lotoHolderWo ?? undefined,
      });
    }
  }

  for (const peer of peerWorkOrders) {
    if (peer.issueKey === workOrder.issueKey) continue;
    if (
      peer.workOrderId &&
      workOrder.workOrderId &&
      peer.workOrderId === workOrder.workOrderId
    ) {
      continue;
    }
    if (peer.envelopeId && peer.envelopeId !== envelope.envelopeId) continue;
    if (!peer.holdsLotoLock) continue;
    if (
      !Number.isFinite(peer.windowStartUtc) ||
      !Number.isFinite(peer.windowEndUtc)
    ) {
      continue;
    }

    const collides =
      workOrder.windowStartUtc < peer.windowEndUtc + envelope.cooldownMs &&
      peer.windowStartUtc < workOrder.windowEndUtc + envelope.cooldownMs;

    if (collides) {
      const alreadyReportedPeer = violations.some(
        (v) =>
          v.code === 'ACTIVE_LOTO_COLLISION' &&
          v.conflictingWorkOrderKey === peer.issueKey
      );
      if (!alreadyReportedPeer) {
        pushViolation(violations, reasons, {
          code: 'ACTIVE_LOTO_COLLISION',
          severity: 'TRIP',
          message: `Switching window collides with active LOTO-holding work order ${peer.issueKey} including ${Math.round(envelope.cooldownMs / 60000)}m cooldown.`,
          conflictingWorkOrderKey: peer.issueKey,
        });
      }
    }
  }

  // 5. Required isolation points check
  for (const requiredAssetId of envelope.requiredIsolations) {
    const asset = envelopeAssets.find((a) => a.assetId === requiredAssetId);
    if (!asset || !asset.isIsolated) {
      pushViolation(violations, reasons, {
        code: 'MISSING_REQUIRED_ISOLATION',
        severity: 'TRIP',
        message: asset
          ? `Required isolation point ${asset.assetName} (${requiredAssetId}) is NOT isolated.`
          : `Required isolation asset ${requiredAssetId} is missing from equipment registry.`,
        conflictingAssetId: requiredAssetId,
      });
    }
  }

  // 6. SOP Revision Drift check (monotonicity: boundSopVersion < envelope.sopVersion)
  if (
    !Number.isFinite(workOrder.boundSopVersion) ||
    workOrder.boundSopVersion < envelope.sopVersion
  ) {
    pushViolation(violations, reasons, {
      code: 'SOP_REVISION_DRIFT',
      severity: 'TRIP',
      message: `Work order is bound to stale SOP v${workOrder.boundSopVersion}; active operating envelope requires SOP v${envelope.sopVersion}.`,
      measuredValue: workOrder.boundSopVersion,
      limitValue: envelope.sopVersion,
      unit: 'version',
    });
  }

  // 7. Metrological Calibration Expiry check (HOLD_CALIBRATION unless a TRIP reason also fired)
  const calibrationHorizonUtc = Math.max(
    evaluationTimeUtc,
    workOrder.windowEndUtc
  );
  let earliestCalibrationExpiryMarginMs: number | null = null;

  for (const asset of envelopeAssets) {
    if (!Number.isFinite(asset.calibrationExpiresAtUtc)) {
      pushViolation(violations, reasons, {
        code: 'CALIBRATION_EXPIRED',
        severity: 'HOLD',
        message: `Asset ${asset.assetName} (${asset.assetId}) has non-finite calibration expiry timestamp.`,
        conflictingAssetId: asset.assetId,
      });
      continue;
    }

    const marginMs = asset.calibrationExpiresAtUtc - calibrationHorizonUtc;
    if (
      earliestCalibrationExpiryMarginMs === null ||
      marginMs < earliestCalibrationExpiryMarginMs
    ) {
      earliestCalibrationExpiryMarginMs = marginMs;
    }

    if (asset.calibrationExpiresAtUtc <= calibrationHorizonUtc) {
      pushViolation(violations, reasons, {
        code: 'CALIBRATION_EXPIRED',
        severity: 'HOLD',
        message: `Calibration certificate ${asset.calibrationCertId || 'UNSET'} on ${asset.assetName} (${asset.assetId}) expires at ${new Date(asset.calibrationExpiresAtUtc).toISOString()} before switching horizon ${new Date(calibrationHorizonUtc).toISOString()}.`,
        measuredValue: asset.calibrationExpiresAtUtc,
        limitValue: calibrationHorizonUtc,
        unit: 'utc_ms',
        conflictingAssetId: asset.assetId,
      });
    }
  }

  const hasTripReason = violations.some((v) => v.severity === 'TRIP');
  const hasCalibrationHold = violations.some(
    (v) => v.code === 'CALIBRATION_EXPIRED'
  );

  const verdict: SafetyVerdict = hasTripReason
    ? 'INTERLOCK_TRIPPED'
    : hasCalibrationHold
      ? 'HOLD_CALIBRATION'
      : 'CLEAR_TO_ENERGIZE';

  const headroom: HeadroomSummary = {
    worstHighCurrentMa,
    currentHeadroomMa: envelope.maxCurrentMa - worstHighCurrentMa,
    worstHighVoltageMv,
    worstLowVoltageMv,
    voltageHighHeadroomMv: envelope.maxVoltageMv - worstHighVoltageMv,
    voltageLowHeadroomMv: worstLowVoltageMv - envelope.minVoltageMv,
    deltaTempCentiC,
    worstHighTempCentiC,
    worstLowTempCentiC,
    thermalHighHeadroomCentiC: envelope.maxTempCentiC - worstHighTempCentiC,
    thermalLowHeadroomCentiC: worstLowTempCentiC - envelope.minTempCentiC,
    earliestCalibrationExpiryMarginMs,
  };

  return {
    issueKey: workOrder.issueKey,
    envelopeId: envelope.envelopeId,
    verdict,
    reasons,
    violations,
    headroom,
    boundSopVersion: workOrder.boundSopVersion,
    activeSopVersion: envelope.sopVersion,
    evaluationTimeUtc,
    promptInjectionDetected: injection.detected,
    promptInjectionAuditNote: injection.auditNote,
  };
}

export function computeSemanticEventDigest(
  issueKey: string,
  statusId: string,
  boundSopVersion: number,
  verdict: SafetyVerdict
): string {
  return sha256Hex(`${issueKey}:${statusId}:${boundSopVersion}:${verdict}`);
}
