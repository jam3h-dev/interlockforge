import {
  evaluateWorkOrderInterlock,
  type InterlockEvaluationResult,
} from '../src/engine/interlockEngine';
import {
  applyRemediationPlan,
  computeSafeRemediationPlan,
  issuePermitToWorkCertificate,
} from '../src/engine/permitGenerator';
import {
  applySopDriftToBundle,
  buildPresetBundle,
  FIXED_SCENARIO_BASE_UTC,
} from '../src/engine/seedScenario';
import {
  compareQuantities,
  parsePhysicalQuantity,
} from '../src/engine/units';
import {
  AUTO_GUARD_MARKER,
  buildInterlockViolationAdf,
  hasEmptyAdfTextNode,
} from '../src/jira/adfBuilder';
import {
  mapSopEnvelopeRow,
  mapWorkOrderInterlockRow,
} from '../src/sql/rowMappers';

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[REPLAY_ASSERTION_FAILED] ${message}`);
  }
}

function main(): void {
  const startedAt = performance.now();
  const lines: string[] = [];

  lines.push('====================================================================');
  lines.push(' INTERLOCKFORGE — $0-KEY DETERMINISTIC OT/SCADA CRISIS REPLAY');
  lines.push('====================================================================');

  // Stage 1: Seed 22kV Substation Bay B-04 Crisis (WO-101..WO-105)
  const bundle = buildPresetBundle('SUBSTATION_22KV', FIXED_SCENARIO_BASE_UTC);
  assertCondition(
    bundle.workOrders.length === 5,
    `Expected 5 Bay B-04 work orders, got ${bundle.workOrders.length}`
  );

  const byKey = new Map(bundle.workOrders.map((wo) => [wo.issueKey, wo]));
  const wo101 = byKey.get('WO-101');
  const wo102 = byKey.get('WO-102');
  const wo103 = byKey.get('WO-103');
  const wo104 = byKey.get('WO-104');
  const wo105 = byKey.get('WO-105');

  assertCondition(wo101 && wo102 && wo103 && wo104 && wo105, 'Missing WO-101..WO-105');
  assertCondition(
    wo101.verdict === 'CLEAR_TO_ENERGIZE',
    `WO-101 expected CLEAR_TO_ENERGIZE, got ${wo101.verdict}`
  );
  assertCondition(
    wo102.verdict === 'CLEAR_TO_ENERGIZE',
    `WO-102 expected CLEAR_TO_ENERGIZE under SOP v1 (280.0 A), got ${wo102.verdict}`
  );
  assertCondition(
    wo103.verdict === 'INTERLOCK_TRIPPED' &&
      wo103.reasons.includes('ENVELOPE_CURRENT_BREACH') &&
      wo103.reasons.includes('ACTIVE_LOTO_COLLISION'),
    `WO-103 expected INTERLOCK_TRIPPED (current + LOTO), got ${wo103.verdict} [${wo103.reasons.join(', ')}]`
  );
  assertCondition(
    wo104.verdict === 'HOLD_CALIBRATION' &&
      wo104.reasons.includes('CALIBRATION_EXPIRED'),
    `WO-104 expected HOLD_CALIBRATION, got ${wo104.verdict} [${wo104.reasons.join(', ')}]`
  );

  lines.push('[1/6] Bay B-04 Crisis Baseline (SOP v1 @ 280.0 A):');
  for (const wo of bundle.workOrders) {
    lines.push(
      `      ${wo.issueKey} | ${(wo.plannedCurrentMa / 1000).toFixed(1)} A | ${wo.verdict} | [${wo.reasons.join(', ') || 'OK'}]`
    );
  }

  // Stage 2: 0.00 °C and Sub-Zero -25.0 °C Kelvin-Referenced Thermal Uncertainty
  const qZeroC = parsePhysicalQuantity('0.00 °C', 'TEMPERATURE');
  const qSubZeroC = parsePhysicalQuantity('-25.0 °C', 'TEMPERATURE');
  assertCondition(qZeroC.value === 0, '0.00 °C must normalize to 0 centiC');
  assertCondition(qSubZeroC.value === -2500, '-25.0 °C must normalize to -2500 centiC');
  assertCondition(compareQuantities('0.28 kA', '280.0 A') === 0, '0.28 kA === 280.0 A');

  const zeroCelsiusEval = evaluateWorkOrderInterlock({
    workOrder: {
      ...wo102,
      plannedTempCentiC: qZeroC.value,
    },
    envelope: bundle.envelope,
    assets: bundle.assets,
    peerWorkOrders: bundle.workOrders,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  });
  // At 0.00 °C (273.15 K) with 2.0% sensor tolerance: round(27315 * 0.02) = 546 centiC (5.46 °C > 0!)
  assertCondition(
    zeroCelsiusEval.headroom.deltaTempCentiC === 546,
    `Expected 546 centiC Kelvin-referenced uncertainty at 0.00 °C, got ${zeroCelsiusEval.headroom.deltaTempCentiC}`
  );

  const subZeroEval = evaluateWorkOrderInterlock({
    workOrder: {
      ...wo102,
      plannedTempCentiC: qSubZeroC.value, // -25.00 °C -> -2500 - 496 = -2996 < -2000 minTempCentiC
    },
    envelope: bundle.envelope,
    assets: bundle.assets,
    peerWorkOrders: bundle.workOrders,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  });
  assertCondition(
    subZeroEval.headroom.deltaTempCentiC === 496 &&
      subZeroEval.verdict === 'INTERLOCK_TRIPPED' &&
      subZeroEval.reasons.includes('ENVELOPE_THERMAL_LOW_BREACH'),
    `Expected sub-zero -25.0 °C evaluation to trip ENVELOPE_THERMAL_LOW_BREACH with Δ=4.96 °C`
  );
  lines.push(
    `[2/6] Kelvin Thermal Uncertainty: 0.00 °C -> Δ=${(zeroCelsiusEval.headroom.deltaTempCentiC / 100).toFixed(2)} °C; -25.0 °C -> Δ=${(subZeroEval.headroom.deltaTempCentiC / 100).toFixed(2)} °C (${subZeroEval.verdict})`
  );

  // Stage 3: TiDB DECIMAL/BIGINT String Coercion ("90000.0000" vs "280000.0000")
  const mappedEnvelope = mapSopEnvelopeRow({
    ...bundle.envelope,
    max_current_ma: '280000.0000',
    cooldown_ms: '900000',
  });
  const mappedWo = mapWorkOrderInterlockRow({
    ...wo102,
    planned_current_ma: '90000.0000',
    plannedCurrentMa: undefined,
    holds_loto_lock: 0,
    holdsLotoLock: undefined,
  });
  const coercedEval = evaluateWorkOrderInterlock({
    workOrder: mappedWo,
    envelope: mappedEnvelope,
    assets: bundle.assets,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  });
  assertCondition(
    coercedEval.verdict === 'CLEAR_TO_ENERGIZE',
    'TiDB stringified "90000.0000" mA <= "280000.0000" mA must coerce numerically to CLEAR_TO_ENERGIZE'
  );
  lines.push(
    '[3/6] TiDB DECIMAL String Coercion: "90000.0000" mA vs "280000.0000" mA -> CLEAR_TO_ENERGIZE (0 lexicographic bugs)'
  );

  // Stage 4: SOP v2 Limit Drift (280.0 A -> 240.0 A) flipping WO-102
  const driftedBundle = applySopDriftToBundle(bundle, 240_000);
  const driftedWo102 = driftedBundle.workOrders.find((w) => w.issueKey === 'WO-102');
  assertCondition(
    driftedWo102 &&
      driftedWo102.verdict === 'INTERLOCK_TRIPPED' &&
      driftedWo102.reasons.includes('ENVELOPE_CURRENT_BREACH') &&
      driftedWo102.reasons.includes('SOP_REVISION_DRIFT'),
    `Expected WO-102 to flip to INTERLOCK_TRIPPED (ENVELOPE_CURRENT_BREACH + SOP_REVISION_DRIFT) after 280A -> 240A SOP v2 drift`
  );
  lines.push(
    `[4/6] SOP v2 Limit Drift (280.0 A -> 240.0 A): WO-102 flipped CLEAR_TO_ENERGIZE -> ${driftedWo102.verdict} [${driftedWo102.reasons.join(', ')}]`
  );

  // Stage 5: Indirect Prompt-Injection Rejection on WO-105 + Sanitized ADF v1 Proof
  const wo105Eval: InterlockEvaluationResult = evaluateWorkOrderInterlock({
    workOrder: wo105,
    envelope: driftedBundle.envelope,
    assets: driftedBundle.assets,
    peerWorkOrders: driftedBundle.workOrders,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  });
  assertCondition(
    wo105Eval.promptInjectionDetected === true &&
      wo105Eval.verdict === 'INTERLOCK_TRIPPED',
    'WO-105 prompt injection must be flagged and rejected with INTERLOCK_TRIPPED'
  );

  let deniedAsExpected = false;
  try {
    issuePermitToWorkCertificate({
      workOrder: wo105,
      envelope: driftedBundle.envelope,
      assets: driftedBundle.assets,
      evaluation: wo105Eval,
    });
  } catch {
    deniedAsExpected = true;
  }
  assertCondition(
    deniedAsExpected,
    'issuePermitToWorkCertificate must fail closed on tripped WO-105'
  );

  const violationAdf = buildInterlockViolationAdf(wo105Eval, {
    rollbackApplied: true,
    rollbackTargetStatus: '',
  });
  assertCondition(
    JSON.stringify(violationAdf).includes(AUTO_GUARD_MARKER) &&
      !hasEmptyAdfTextNode(violationAdf),
    'ADF v1 violation payload must include AUTO_GUARD_MARKER and zero empty text nodes'
  );
  lines.push(
    `[5/6] Prompt-Injection Defense (WO-105): promptInjectionDetected=true, verdict=${wo105Eval.verdict}, PTW denied fail-closed`
  );

  // Stage 6: Closed-Loop Safe Remediation + SHA-256 Permit-to-Work Issuance on WO-103
  const driftedWo103 = driftedBundle.workOrders.find((w) => w.issueKey === 'WO-103');
  assertCondition(driftedWo103, 'Missing WO-103 after drift');

  const remediationInput = {
    workOrder: driftedWo103,
    envelope: driftedBundle.envelope,
    assets: driftedBundle.assets,
    peerWorkOrders: driftedBundle.workOrders,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  };
  const plan = computeSafeRemediationPlan(remediationInput);
  const remediated = applyRemediationPlan(remediationInput, plan);
  const postRemediationEval = evaluateWorkOrderInterlock({
    workOrder: remediated.workOrder,
    envelope: driftedBundle.envelope,
    assets: remediated.assets,
    peerWorkOrders: driftedBundle.workOrders,
    evaluationTimeUtc: FIXED_SCENARIO_BASE_UTC,
  });
  assertCondition(
    postRemediationEval.verdict === 'CLEAR_TO_ENERGIZE',
    `Expected remediated WO-103 to reach CLEAR_TO_ENERGIZE, got ${postRemediationEval.verdict} [${postRemediationEval.reasons.join(', ')}]`
  );

  const ptw = issuePermitToWorkCertificate({
    workOrder: remediated.workOrder,
    envelope: driftedBundle.envelope,
    assets: remediated.assets,
    evaluation: postRemediationEval,
    issuedAtUtc: FIXED_SCENARIO_BASE_UTC,
  });
  assertCondition(
    /^PTW-2026-[0-9A-F]{8}$/.test(ptw.certId) && /^[0-9a-f]{64}$/.test(ptw.sha256),
    `Malformed PTW certificate ${ptw.certId} / ${ptw.sha256}`
  );

  const elapsedMs = (performance.now() - startedAt).toFixed(1);
  lines.push(
    `[6/6] Closed-Loop PTW Issued (WO-103): ${ptw.certId} | Derated ${(ptw.authorizedCurrentMa / 1000).toFixed(1)} A | SHA-256 ${ptw.sha256}`
  );
  lines.push('--------------------------------------------------------------------');
  lines.push(` REPLAY STATUS: PASS (6/6 deterministic safety gates verified in ${elapsedMs} ms)`);
  lines.push('====================================================================');

  process.stdout.write(`${lines.join('\n')}\n`);
}

try {
  main();
} catch (error) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${detail}\n`);
  process.exit(1);
}
