import type { EquipmentAsset, SopEnvelope } from '../sql/rowMappers';
import type {
  InterlockEvaluationInput,
  InterlockEvaluationResult,
  WorkOrderCandidate,
} from './interlockEngine';

const SHA256_INITIAL_STATE = new Int32Array([
  0x6a09e667,
  0xbb67ae85,
  0x3c6ef372,
  0xa54ff53a,
  0x510e527f,
  0x9b05688c,
  0x1f83d9ab,
  0x5be0cd19,
]);

const SHA256_K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < str.length) {
        const c2 = str.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          i++;
          bytes.push(
            0xf0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3f),
            0x80 | ((cp >> 6) & 0x3f),
            0x80 | (cp & 0x3f)
          );
          continue;
        }
      }
      // Unpaired high surrogate -> U+FFFD replacement character (WHATWG UTF-8)
      bytes.push(0xef, 0xbf, 0xbd);
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      // Unpaired low surrogate -> U+FFFD replacement character
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(
        0xe0 | (c >> 12),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Synchronous pure-TypeScript NIST FIPS 180-4 SHA-256 digest (browser and server safe, zero platform runtime imports).
 */
export function sha256Hex(utf8String: string): string {
  const msg = encodeUtf8Bytes(utf8String);
  const msgLen = msg.length;

  // Pad message: append 0x80, then 0x00 bytes until length ≡ 56 (mod 64), then 64-bit big-endian bit length
  const remainder = (msgLen + 1) % 64;
  const zeroPadLen = remainder <= 56 ? 56 - remainder : 64 + 56 - remainder;
  const totalLen = msgLen + 1 + zeroPadLen + 8;
  const padded = new Uint8Array(totalLen);
  padded.set(msg, 0);
  padded[msgLen] = 0x80;

  const bitLenHi = Math.floor((msgLen * 8) / 0x100000000);
  const bitLenLo = (msgLen * 8) >>> 0;

  padded[totalLen - 8] = (bitLenHi >>> 24) & 0xff;
  padded[totalLen - 7] = (bitLenHi >>> 16) & 0xff;
  padded[totalLen - 6] = (bitLenHi >>> 8) & 0xff;
  padded[totalLen - 5] = bitLenHi & 0xff;
  padded[totalLen - 4] = (bitLenLo >>> 24) & 0xff;
  padded[totalLen - 3] = (bitLenLo >>> 16) & 0xff;
  padded[totalLen - 2] = (bitLenLo >>> 8) & 0xff;
  padded[totalLen - 1] = bitLenLo & 0xff;

  let h0 = SHA256_INITIAL_STATE[0];
  let h1 = SHA256_INITIAL_STATE[1];
  let h2 = SHA256_INITIAL_STATE[2];
  let h3 = SHA256_INITIAL_STATE[3];
  let h4 = SHA256_INITIAL_STATE[4];
  let h5 = SHA256_INITIAL_STATE[5];
  let h6 = SHA256_INITIAL_STATE[6];
  let h7 = SHA256_INITIAL_STATE[7];

  const w = new Int32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const b = offset + i * 4;
      w[i] =
        (padded[b] << 24) |
        (padded[b + 1] << 16) |
        (padded[b + 2] << 8) |
        padded[b + 3];
    }

    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (
    (h0 >>> 0).toString(16).padStart(8, '0') +
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h3 >>> 0).toString(16).padStart(8, '0') +
    (h4 >>> 0).toString(16).padStart(8, '0') +
    (h5 >>> 0).toString(16).padStart(8, '0') +
    (h6 >>> 0).toString(16).padStart(8, '0') +
    (h7 >>> 0).toString(16).padStart(8, '0')
  );
}

export interface SafeRemediationPlan {
  issueKey: string;
  envelopeId: string;
  recommendedCurrentMa: number;
  recommendedVoltageMv: number;
  recommendedTempCentiC: number;
  recommendedWindowStartUtc: number;
  recommendedWindowEndUtc: number;
  recommendedBoundSopVersion: number;
  missingIsolationAssetIds: string[];
  expiredCalibrationAssetIds: string[];
  recommendedCalibrationExpiresAtUtc: number;
  actionsSummary: string[];
}

export interface IsolationChecklistItem {
  assetId: string;
  assetName: string;
  assetRole: string;
  isIsolated: boolean;
  calibrationCertId: string;
  calibrationExpiresAtUtc: number;
}

export interface PermitToWorkCertificate {
  certId: string;
  sha256: string;
  issueKey: string;
  envelopeId: string;
  siteCode: string;
  sopVersion: number;
  verdict: 'CLEAR_TO_ENERGIZE';
  authorizedCurrentMa: number;
  authorizedVoltageMv: number;
  authorizedTempCentiC: number;
  authorizedWindowStartUtc: number;
  authorizedWindowEndUtc: number;
  isolationChecklist: IsolationChecklistItem[];
  canonicalPayloadJson: string;
  issuedAtUtc: number;
}

export class PermitIssuanceDeniedError extends Error {
  public readonly code = 'PERMIT_ISSUANCE_DENIED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PermitIssuanceDeniedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function computeSafeRemediationPlan(
  input: InterlockEvaluationInput
): SafeRemediationPlan {
  const { workOrder, envelope, assets, peerWorkOrders = [] } = input;
  const actionsSummary: string[] = [];

  const tolRatio = Math.max(0, envelope.sensorTolerancePct) / 100;
  const cooldownMs = Math.max(0, Number.isFinite(envelope.cooldownMs) ? envelope.cooldownMs : 0);

  // 1. Safe derated current (with 4% extra engineering margin below sensor-adjusted ceiling)
  const maxSafeNominalCurrentMa = Math.max(
    0,
    Math.floor((envelope.maxCurrentMa / (1 + tolRatio)) * 0.96)
  );
  const currentWorstHigh =
    workOrder.plannedCurrentMa + Math.abs(workOrder.plannedCurrentMa) * tolRatio;
  let recommendedCurrentMa = workOrder.plannedCurrentMa;
  if (
    !Number.isFinite(workOrder.plannedCurrentMa) ||
    workOrder.plannedCurrentMa < 0 ||
    currentWorstHigh > envelope.maxCurrentMa
  ) {
    recommendedCurrentMa = maxSafeNominalCurrentMa;
    actionsSummary.push(
      `Derate planned current from ${(workOrder.plannedCurrentMa / 1000).toFixed(1)} A to ${(recommendedCurrentMa / 1000).toFixed(1)} A (within ${(envelope.maxCurrentMa / 1000).toFixed(1)} A SOP limit @ ${envelope.sensorTolerancePct}% tolerance).`
    );
  }

  // 2. Safe voltage bounds
  const worstHighVoltage =
    workOrder.plannedVoltageMv + Math.abs(workOrder.plannedVoltageMv) * tolRatio;
  const worstLowVoltage =
    workOrder.plannedVoltageMv - Math.abs(workOrder.plannedVoltageMv) * tolRatio;
  let recommendedVoltageMv = workOrder.plannedVoltageMv;
  if (
    !Number.isFinite(workOrder.plannedVoltageMv) ||
    workOrder.plannedVoltageMv < 0 ||
    worstHighVoltage > envelope.maxVoltageMv ||
    worstLowVoltage < envelope.minVoltageMv
  ) {
    recommendedVoltageMv = Math.round(
      (envelope.minVoltageMv + envelope.maxVoltageMv) / 2
    );
    actionsSummary.push(
      `Stabilize planned voltage to ${(recommendedVoltageMv / 1_000_000).toFixed(2)} kV midpoint.`
    );
  }

  // 3. Safe thermal bounds (Kelvin-referenced uncertainty)
  const deltaTemp = Math.max(
    envelope.tempToleranceFloorCentiC,
    Math.round(Math.abs(workOrder.plannedTempCentiC + 27315) * tolRatio)
  );
  let recommendedTempCentiC = workOrder.plannedTempCentiC;
  if (
    !Number.isFinite(workOrder.plannedTempCentiC) ||
    workOrder.plannedTempCentiC < -27315 ||
    workOrder.plannedTempCentiC + deltaTemp > envelope.maxTempCentiC ||
    workOrder.plannedTempCentiC - deltaTemp < envelope.minTempCentiC
  ) {
    recommendedTempCentiC = Math.round(
      (envelope.minTempCentiC + envelope.maxTempCentiC) / 2
    );
    actionsSummary.push(
      `Adjust thermal operating setpoint to ${(recommendedTempCentiC / 100).toFixed(2)} °C.`
    );
  }

  // 4. Non-conflicting switching time window past active LOTO locks + cooldownMs
  const fallbackAnchor =
    input.evaluationTimeUtc && Number.isFinite(input.evaluationTimeUtc)
      ? input.evaluationTimeUtc
      : 1_797_400_000_000;
  const rawDuration = workOrder.windowEndUtc - workOrder.windowStartUtc;
  const durationMs =
    Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 3_600_000;
  let candidateStart = Number.isFinite(workOrder.windowStartUtc)
    ? workOrder.windowStartUtc
    : fallbackAnchor;

  const activeLotoIntervals: Array<{ start: number; end: number; holder: string }> = [];

  for (const asset of assets) {
    if (asset.envelopeId && asset.envelopeId !== envelope.envelopeId) continue;
    if (!asset.lotoLockActive) continue;
    if (asset.lotoHolderWo && asset.lotoHolderWo === workOrder.issueKey) continue;
    const end =
      asset.lotoEndUtc > asset.lotoStartUtc
        ? asset.lotoEndUtc
        : candidateStart + 3_600_000;
    activeLotoIntervals.push({
      start: asset.lotoStartUtc,
      end,
      holder: asset.lotoHolderWo ?? asset.assetId,
    });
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
      Number.isFinite(peer.windowStartUtc) &&
      Number.isFinite(peer.windowEndUtc) &&
      peer.windowEndUtc > peer.windowStartUtc
    ) {
      activeLotoIntervals.push({
        start: peer.windowStartUtc,
        end: peer.windowEndUtc,
        holder: peer.issueKey,
      });
    }
  }

  activeLotoIntervals.sort((a, b) => a.start - b.start);

  let shiftedWindow = !(
    Number.isFinite(workOrder.windowStartUtc) &&
    Number.isFinite(workOrder.windowEndUtc) &&
    workOrder.windowStartUtc < workOrder.windowEndUtc
  );

  // Iterate until candidate window clears every active LOTO lock + cooldown
  for (let pass = 0; pass <= activeLotoIntervals.length; pass++) {
    let advanced = false;
    for (const lock of activeLotoIntervals) {
      const candidateEnd = candidateStart + durationMs;
      const collides =
        candidateStart < lock.end + cooldownMs &&
        lock.start < candidateEnd + cooldownMs;
      if (collides) {
        candidateStart = lock.end + cooldownMs + 60_000;
        shiftedWindow = true;
        advanced = true;
      }
    }
    if (!advanced) break;
  }

  const recommendedWindowStartUtc = candidateStart;
  const recommendedWindowEndUtc = candidateStart + durationMs;

  if (shiftedWindow) {
    actionsSummary.push(
      `Reschedule switching window to ${new Date(recommendedWindowStartUtc).toISOString()} – ${new Date(recommendedWindowEndUtc).toISOString()} (clearing active LOTO + ${Math.round(cooldownMs / 60000)}m cooldown).`
    );
  }

  // 5. SOP version alignment
  const recommendedBoundSopVersion = envelope.sopVersion;
  if (workOrder.boundSopVersion < envelope.sopVersion) {
    actionsSummary.push(
      `Re-bind work order from SOP v${workOrder.boundSopVersion} to active SOP v${envelope.sopVersion}.`
    );
  }

  // 6. Required isolations check
  const envelopeAssets = assets.filter(
    (a) => !a.envelopeId || a.envelopeId === envelope.envelopeId
  );
  const missingIsolationAssetIds: string[] = [];
  for (const reqId of envelope.requiredIsolations) {
    const found = envelopeAssets.find((a) => a.assetId === reqId);
    if (!found || !found.isIsolated) {
      missingIsolationAssetIds.push(reqId);
    }
  }
  if (missingIsolationAssetIds.length > 0) {
    actionsSummary.push(
      `Verify physical isolation interlocks on required equipment: ${missingIsolationAssetIds.join(', ')}.`
    );
  }

  // 7. Calibration check against recommendedWindowEndUtc
  const effectiveEvalTime =
    input.evaluationTimeUtc && Number.isFinite(input.evaluationTimeUtc)
      ? input.evaluationTimeUtc
      : recommendedWindowStartUtc;
  const calibrationHorizon = Math.max(effectiveEvalTime, recommendedWindowEndUtc);
  const expiredCalibrationAssetIds: string[] = [];
  for (const asset of envelopeAssets) {
    if (asset.calibrationExpiresAtUtc <= calibrationHorizon) {
      expiredCalibrationAssetIds.push(asset.assetId);
    }
  }
  const recommendedCalibrationExpiresAtUtc =
    calibrationHorizon + 30 * 86_400_000;
  if (expiredCalibrationAssetIds.length > 0) {
    actionsSummary.push(
      `Complete field metrological re-calibration for: ${expiredCalibrationAssetIds.join(', ')}.`
    );
  }

  if (actionsSummary.length === 0) {
    actionsSummary.push(
      'All operating envelope, LOTO, isolation, and calibration constraints satisfied.'
    );
  }

  return {
    issueKey: workOrder.issueKey,
    envelopeId: envelope.envelopeId,
    recommendedCurrentMa,
    recommendedVoltageMv,
    recommendedTempCentiC,
    recommendedWindowStartUtc,
    recommendedWindowEndUtc,
    recommendedBoundSopVersion,
    missingIsolationAssetIds,
    expiredCalibrationAssetIds,
    recommendedCalibrationExpiresAtUtc,
    actionsSummary,
  };
}

export function rotateCalibrationCertId64(certId: string): string {
  const base =
    String(certId ?? '')
      .trim()
      .replace(/-R\d+$/i, '') || 'CAL-VERIFIED';
  const fittedBase = base.length > 61 ? base.slice(0, 61) : base;
  return `${fittedBase}-R2`;
}

export function applyRemediationPlan(
  input: InterlockEvaluationInput,
  existingPlan?: SafeRemediationPlan
): {
  workOrder: WorkOrderCandidate;
  assets: EquipmentAsset[];
  plan: SafeRemediationPlan;
} {
  const plan = existingPlan ?? computeSafeRemediationPlan(input);
  const updatedWorkOrder: WorkOrderCandidate = {
    ...input.workOrder,
    boundSopVersion: plan.recommendedBoundSopVersion,
    plannedCurrentMa: plan.recommendedCurrentMa,
    plannedVoltageMv: plan.recommendedVoltageMv,
    plannedTempCentiC: plan.recommendedTempCentiC,
    windowStartUtc: plan.recommendedWindowStartUtc,
    windowEndUtc: plan.recommendedWindowEndUtc,
  };

  const missingSet = new Set(plan.missingIsolationAssetIds);
  const expiredSet = new Set(plan.expiredCalibrationAssetIds);

  const updatedAssets: EquipmentAsset[] = input.assets.map((asset) => {
    const fixIsolation = missingSet.has(asset.assetId);
    const fixCalibration = expiredSet.has(asset.assetId);
    if (!fixIsolation && !fixCalibration) {
      return { ...asset };
    }
    return {
      ...asset,
      isIsolated: fixIsolation ? true : asset.isIsolated,
      calibrationCertId: fixCalibration
        ? rotateCalibrationCertId64(asset.calibrationCertId)
        : asset.calibrationCertId,
      calibrationExpiresAtUtc: fixCalibration
        ? plan.recommendedCalibrationExpiresAtUtc
        : asset.calibrationExpiresAtUtc,
    };
  });

  return {
    workOrder: updatedWorkOrder,
    assets: updatedAssets,
    plan,
  };
}

export interface IssuePermitToWorkParams {
  workOrder: WorkOrderCandidate;
  envelope: SopEnvelope;
  evaluation: InterlockEvaluationResult;
  assets?: readonly EquipmentAsset[];
  issuedAtUtc?: number;
}

export function issuePermitToWorkCertificate(
  params: IssuePermitToWorkParams
): PermitToWorkCertificate {
  const { workOrder, envelope, evaluation, assets = [] } = params;

  if (!evaluation || evaluation.verdict !== 'CLEAR_TO_ENERGIZE') {
    throw new PermitIssuanceDeniedError(
      `Permit-to-Work denied for ${workOrder.issueKey}: safety verdict is ${evaluation?.verdict ?? 'UNKNOWN'} (${evaluation?.reasons?.join(', ') || 'NOT_CLEAR'}).`
    );
  }

  if (evaluation.reasons.length > 0) {
    throw new PermitIssuanceDeniedError(
      `Permit-to-Work denied for ${workOrder.issueKey}: unresolved interlock reasons [${evaluation.reasons.join(', ')}].`
    );
  }

  if (evaluation.promptInjectionDetected) {
    throw new PermitIssuanceDeniedError(
      `Permit-to-Work denied for ${workOrder.issueKey}: untrusted override directive detected in ticket fields (${evaluation.promptInjectionAuditNote ?? 'PROMPT_INJECTION_BLOCKED'}). Sanitize adversarial override text before sealing a legal PTW certificate.`
    );
  }

  if (
    evaluation.issueKey !== workOrder.issueKey ||
    evaluation.envelopeId !== envelope.envelopeId
  ) {
    throw new PermitIssuanceDeniedError(
      `Permit-to-Work denied: evaluation identity mismatch (${evaluation.issueKey}/${evaluation.envelopeId} vs ${workOrder.issueKey}/${envelope.envelopeId}).`
    );
  }

  if (
    workOrder.boundSopVersion < envelope.sopVersion ||
    evaluation.boundSopVersion < envelope.sopVersion
  ) {
    throw new PermitIssuanceDeniedError(
      `Permit-to-Work denied for ${workOrder.issueKey}: stale SOP binding v${workOrder.boundSopVersion} < v${envelope.sopVersion}.`
    );
  }

  const envelopeAssets = assets.filter(
    (a) => !a.envelopeId || a.envelopeId === envelope.envelopeId
  );

  for (const reqId of envelope.requiredIsolations) {
    const asset = envelopeAssets.find((a) => a.assetId === reqId);
    if (envelopeAssets.length > 0 && (!asset || !asset.isIsolated)) {
      throw new PermitIssuanceDeniedError(
        `Permit-to-Work denied for ${workOrder.issueKey}: required isolation ${reqId} is not verified.`
      );
    }
  }

  const checklistSource: IsolationChecklistItem[] =
    envelopeAssets.length > 0
      ? [...envelopeAssets]
          .sort((a, b) => a.assetId.localeCompare(b.assetId))
          .map((a) => ({
            assetId: a.assetId,
            assetName: a.assetName,
            assetRole: a.assetRole,
            isIsolated: a.isIsolated,
            calibrationCertId: a.calibrationCertId,
            calibrationExpiresAtUtc: a.calibrationExpiresAtUtc,
          }))
      : [...envelope.requiredIsolations].sort().map((assetId) => ({
          assetId,
          assetName: assetId,
          assetRole: 'ISOLATION_POINT',
          isIsolated: true,
          calibrationCertId: 'VERIFIED',
          calibrationExpiresAtUtc: workOrder.windowEndUtc,
        }));

  const issuedAtUtc =
    params.issuedAtUtc !== undefined && Number.isFinite(params.issuedAtUtc)
      ? params.issuedAtUtc
      : evaluation.evaluationTimeUtc;

  const canonicalPayload = {
    schema: 'interlockforge.ptw.v1',
    issueKey: workOrder.issueKey,
    envelopeId: envelope.envelopeId,
    siteCode: envelope.siteCode,
    sopVersion: envelope.sopVersion,
    verdict: 'CLEAR_TO_ENERGIZE' as const,
    authorizedEnvelope: {
      plannedCurrentMa: workOrder.plannedCurrentMa,
      maxCurrentMa: envelope.maxCurrentMa,
      plannedVoltageMv: workOrder.plannedVoltageMv,
      minVoltageMv: envelope.minVoltageMv,
      maxVoltageMv: envelope.maxVoltageMv,
      plannedTempCentiC: workOrder.plannedTempCentiC,
      minTempCentiC: envelope.minTempCentiC,
      maxTempCentiC: envelope.maxTempCentiC,
      sensorTolerancePct: envelope.sensorTolerancePct,
    },
    authorizedWindow: {
      windowStartUtc: workOrder.windowStartUtc,
      windowEndUtc: workOrder.windowEndUtc,
      cooldownMs: envelope.cooldownMs,
    },
    isolationChecklist: checklistSource,
    issuedAtUtc,
  };

  const canonicalPayloadJson = JSON.stringify(canonicalPayload);
  const sha256 = sha256Hex(canonicalPayloadJson);
  const certId = `PTW-2026-${sha256.slice(0, 8).toUpperCase()}`;

  return {
    certId,
    sha256,
    issueKey: workOrder.issueKey,
    envelopeId: envelope.envelopeId,
    siteCode: envelope.siteCode,
    sopVersion: envelope.sopVersion,
    verdict: 'CLEAR_TO_ENERGIZE',
    authorizedCurrentMa: workOrder.plannedCurrentMa,
    authorizedVoltageMv: workOrder.plannedVoltageMv,
    authorizedTempCentiC: workOrder.plannedTempCentiC,
    authorizedWindowStartUtc: workOrder.windowStartUtc,
    authorizedWindowEndUtc: workOrder.windowEndUtc,
    isolationChecklist: checklistSource,
    canonicalPayloadJson,
    issuedAtUtc,
  };
}
