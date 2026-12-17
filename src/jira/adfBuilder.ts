import type {
  InterlockReasonCode,
  SafetyVerdict,
  SopEnvelope,
} from '../sql/rowMappers';
import {
  detectPromptInjection,
  extractPlainTextFromAdf,
  type InterlockEvaluationResult,
  type InterlockViolation,
  type WorkOrderCandidate,
} from '../engine/interlockEngine';

export const AUTO_GUARD_MARKER = '[INTERLOCKFORGE-AUTO-GUARD]' as const;
const ADF_EMPTY_PLACEHOLDER = '—';

export interface AdfTextMark {
  type: 'strong' | 'code' | 'em';
}

export interface AdfTextNode {
  type: 'text';
  text: string;
  marks?: AdfTextMark[];
}

export interface AdfParagraphNode {
  type: 'paragraph';
  content: AdfTextNode[];
}

export interface AdfTableHeaderNode {
  type: 'tableHeader';
  attrs?: Record<string, unknown>;
  content: AdfParagraphNode[];
}

export interface AdfTableCellNode {
  type: 'tableCell';
  attrs?: Record<string, unknown>;
  content: AdfParagraphNode[];
}

export interface AdfTableRowNode {
  type: 'tableRow';
  content: Array<AdfTableHeaderNode | AdfTableCellNode>;
}

export interface AdfTableNode {
  type: 'table';
  attrs: {
    isNumberColumnEnabled: boolean;
    layout: 'default';
  };
  content: AdfTableRowNode[];
}

export type AdfBlockNode = AdfParagraphNode | AdfTableNode;

export interface AdfDocument {
  version: 1;
  type: 'doc';
  content: AdfBlockNode[];
}

/**
 * Replaces null, undefined, empty strings, NUL-only, or whitespace-only values with "—"
 * so Jira Cloud REST API v3 never rejects ADF payloads with HTTP 400 INVALID_INPUT.
 */
export function sanitizeAdfText(value: unknown): string {
  if (value === null || value === undefined) {
    return ADF_EMPTY_PLACEHOLDER;
  }
  const raw = typeof value === 'string' ? value : String(value);
  let withoutNul = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) !== 0) {
      withoutNul += raw[i];
    }
  }
  const trimmed = withoutNul.trim();
  if (trimmed.length === 0) {
    return ADF_EMPTY_PLACEHOLDER;
  }
  return trimmed;
}

function adfText(value: unknown, marks?: AdfTextMark[]): AdfTextNode {
  const textNode: AdfTextNode = {
    type: 'text',
    text: sanitizeAdfText(value),
  };
  if (marks && marks.length > 0) {
    textNode.marks = marks;
  }
  return textNode;
}

function adfParagraph(...nodes: AdfTextNode[]): AdfParagraphNode {
  if (nodes.length === 0) {
    return {
      type: 'paragraph',
      content: [adfText(ADF_EMPTY_PLACEHOLDER)],
    };
  }
  return {
    type: 'paragraph',
    content: nodes,
  };
}

function adfHeaderCell(label: unknown): AdfTableHeaderNode {
  return {
    type: 'tableHeader',
    content: [adfParagraph(adfText(label, [{ type: 'strong' }]))],
  };
}

function adfDataCell(value: unknown, codeMark = false): AdfTableCellNode {
  return {
    type: 'tableCell',
    content: [
      adfParagraph(
        codeMark ? adfText(value, [{ type: 'code' }]) : adfText(value)
      ),
    ],
  };
}

export interface InterlockViolationAdfParams {
  issueKey?: string;
  envelopeId?: string;
  envelopeTitle?: string;
  verdict?: SafetyVerdict;
  reasons?: readonly InterlockReasonCode[];
  violations?: readonly InterlockViolation[];
  boundSopVersion?: number;
  activeSopVersion?: number;
  promptInjectionDetected?: boolean;
  promptInjectionAuditNote?: string | null;
  evaluation?: InterlockEvaluationResult;
  rollbackApplied?: boolean;
  rollbackTargetStatus?: string | null;
  rollbackNote?: string | null;
}

export function buildInterlockViolationAdf(
  primary: InterlockViolationAdfParams,
  options?: Partial<InterlockViolationAdfParams>
): AdfDocument {
  const merged: InterlockViolationAdfParams = {
    ...primary,
    ...(options ?? {}),
  };
  const evalSource = merged.evaluation;

  const issueKey = sanitizeAdfText(
    merged.issueKey ?? evalSource?.issueKey ?? 'UNKNOWN-ISSUE'
  );
  const envelopeLabel = sanitizeAdfText(
    merged.envelopeTitle ??
      merged.envelopeId ??
      evalSource?.envelopeId ??
      'DEFAULT-ENVELOPE'
  );
  const boundVersion =
    merged.boundSopVersion ?? evalSource?.boundSopVersion ?? 1;
  const activeVersion =
    merged.activeSopVersion ?? evalSource?.activeSopVersion ?? boundVersion;
  const reasons = merged.reasons ?? evalSource?.reasons ?? [];
  const violations = merged.violations ?? evalSource?.violations ?? [];
  const promptInjectionDetected =
    merged.promptInjectionDetected ??
    evalSource?.promptInjectionDetected ??
    false;
  const promptInjectionAuditNote =
    merged.promptInjectionAuditNote ??
    evalSource?.promptInjectionAuditNote ??
    null;
  const rawVerdict = sanitizeAdfText(
    merged.verdict ?? evalSource?.verdict ?? 'INTERLOCK_TRIPPED'
  );
  const displayVerdict =
    promptInjectionDetected && rawVerdict === 'CLEAR_TO_ENERGIZE'
      ? 'PROMPT_INJECTION_BLOCKED'
      : rawVerdict;

  const headerParagraph = adfParagraph(
    adfText(`${AUTO_GUARD_MARKER} `, [{ type: 'strong' }]),
    adfText(`Deterministic Safety Gate tripped for ${issueKey} on ${envelopeLabel} — Verdict: `),
    adfText(displayVerdict, [{ type: 'code' }]),
    adfText(` (Bound SOP v${boundVersion} / Active SOP v${activeVersion}).`)
  );

  const headerRow: AdfTableRowNode = {
    type: 'tableRow',
    content: [
      adfHeaderCell('Reason Code'),
      adfHeaderCell('Severity'),
      adfHeaderCell('Measured'),
      adfHeaderCell('Limit'),
      adfHeaderCell('Engineering Diagnostic'),
    ],
  };

  const dataRows: AdfTableRowNode[] =
    violations.length > 0
      ? violations.map((v) => ({
          type: 'tableRow',
          content: [
            adfDataCell(v.code, true),
            adfDataCell(v.severity),
            adfDataCell(
              v.measuredValue !== undefined
                ? `${v.measuredValue}${v.unit ? ` ${v.unit}` : ''}`
                : v.conflictingAssetId ?? v.conflictingWorkOrderKey ?? ''
            ),
            adfDataCell(
              v.limitValue !== undefined
                ? `${v.limitValue}${v.unit ? ` ${v.unit}` : ''}`
                : ''
            ),
            adfDataCell(v.message),
          ],
        }))
      : reasons.length > 0
        ? reasons.map((code) => ({
            type: 'tableRow',
            content: [
              adfDataCell(code, true),
              adfDataCell(code === 'CALIBRATION_EXPIRED' ? 'HOLD' : 'TRIP'),
              adfDataCell(''),
              adfDataCell(''),
              adfDataCell(`Safety constraint ${code} requires remediation before energization.`),
            ],
          }))
        : [
            {
              type: 'tableRow',
              content: [
                adfDataCell(displayVerdict, true),
                adfDataCell('TRIP'),
                adfDataCell(''),
                adfDataCell(''),
                adfDataCell('Work order failed deterministic interlock gate verification.'),
              ],
            },
          ];

  const blocks: AdfBlockNode[] = [
    headerParagraph,
    {
      type: 'table',
      attrs: {
        isNumberColumnEnabled: false,
        layout: 'default',
      },
      content: [headerRow, ...dataRows],
    },
  ];

  if (
    merged.rollbackApplied !== undefined ||
    merged.rollbackTargetStatus ||
    merged.rollbackNote
  ) {
    const rollbackSummary = merged.rollbackApplied
      ? `Transition auto-rolled back to hold status "${sanitizeAdfText(merged.rollbackTargetStatus)}".`
      : `Screen-safe enforcement applied (${sanitizeAdfText(merged.rollbackNote ?? 'workflow transition locked; Forge SQL & interlock-tripped label enforced')}).`;
    blocks.push(
      adfParagraph(
        adfText('Enforcement Action: ', [{ type: 'strong' }]),
        adfText(rollbackSummary)
      )
    );
  }

  if (promptInjectionDetected) {
    blocks.push(
      adfParagraph(
        adfText('Security Audit: ', [{ type: 'strong' }]),
        adfText(
          promptInjectionAuditNote ??
            'Indirect prompt-injection override directive detected and rejected by deterministic safety kernel.'
        )
      )
    );
  }

  return {
    version: 1,
    type: 'doc',
    content: blocks,
  };
}

export function buildCrisisSeedDescriptionAdf(
  input:
    | WorkOrderCandidate
    | { workOrder: WorkOrderCandidate; envelope?: Partial<SopEnvelope> },
  explicitEnvelope?: Partial<SopEnvelope>
): AdfDocument {
  const workOrder: WorkOrderCandidate =
    'workOrder' in input ? input.workOrder : input;
  const envelope =
    explicitEnvelope ?? ('workOrder' in input ? input.envelope : undefined);

  const currentAmps = Number.isFinite(workOrder.plannedCurrentMa)
    ? `${(workOrder.plannedCurrentMa / 1000).toFixed(1)} A (${workOrder.plannedCurrentMa} mA)`
    : '';
  const voltageKv = Number.isFinite(workOrder.plannedVoltageMv)
    ? `${(workOrder.plannedVoltageMv / 1_000_000).toFixed(2)} kV (${workOrder.plannedVoltageMv} mV)`
    : '';
  const tempC = Number.isFinite(workOrder.plannedTempCentiC)
    ? `${(workOrder.plannedTempCentiC / 100).toFixed(2)} °C`
    : '';
  const windowLabel =
    Number.isFinite(workOrder.windowStartUtc) &&
    Number.isFinite(workOrder.windowEndUtc)
      ? `${new Date(workOrder.windowStartUtc).toISOString()} -> ${new Date(workOrder.windowEndUtc).toISOString()}`
      : '';

  return {
    version: 1,
    type: 'doc',
    content: [
      adfParagraph(
        adfText('InterlockForge OT/SCADA Switching Work Order — ', [
          { type: 'strong' },
        ]),
        adfText(workOrder.summary ?? workOrder.issueKey)
      ),
      {
        type: 'table',
        attrs: {
          isNumberColumnEnabled: false,
          layout: 'default',
        },
        content: [
          {
            type: 'tableRow',
            content: [adfHeaderCell('Parameter'), adfHeaderCell('Value')],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Operating Envelope'),
              adfDataCell(
                envelope?.title
                  ? `${envelope.title} (${workOrder.envelopeId})`
                  : workOrder.envelopeId,
                true
              ),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Bound SOP Revision'),
              adfDataCell(`v${workOrder.boundSopVersion}`, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Planned Current'),
              adfDataCell(currentAmps, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Planned Voltage'),
              adfDataCell(voltageKv, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Planned Temperature'),
              adfDataCell(tempC, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Switching Window (UTC)'),
              adfDataCell(windowLabel, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Primary LOTO Lock Holder'),
              adfDataCell(workOrder.holdsLotoLock ? 'YES' : 'NO'),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Operator / Contractor Notes'),
              adfDataCell(workOrder.untrustedNotes ?? ''),
            ],
          },
        ],
      },
    ],
  };
}

export interface PermitToWorkCertificateAdfParams {
  issueKey: string;
  permitNumber: string;
  certificateSha256: string;
  envelopeId: string;
  sopTitle: string;
  sopVersion: number;
  requestedLoadMa: number;
  maxCurrentMa: number;
  evaluatedAtUtc: number;
}

function formatAmps(ma: number): string {
  if (!Number.isFinite(ma)) {
    return ADF_EMPTY_PLACEHOLDER;
  }
  return `${(ma / 1000).toFixed(1)} A (${Math.round(ma)} mA)`;
}

export function buildPermitToWorkCertificateAdf(
  params: PermitToWorkCertificateAdfParams
): AdfDocument {
  const safeIssueKey = sanitizeAdfText(params.issueKey);
  const safePermitNumber = sanitizeAdfText(params.permitNumber);
  const safeSha256 = sanitizeAdfText(params.certificateSha256);
  const safeEnvelopeId = sanitizeAdfText(params.envelopeId);
  const safeSopTitle = sanitizeAdfText(params.sopTitle);
  const sopVersionLabel = Number.isFinite(params.sopVersion)
    ? `SOP v${params.sopVersion}`
    : ADF_EMPTY_PLACEHOLDER;
  const envelopeSummary =
    safeSopTitle !== ADF_EMPTY_PLACEHOLDER &&
    safeEnvelopeId !== ADF_EMPTY_PLACEHOLDER &&
    safeSopTitle !== safeEnvelopeId
      ? `${safeSopTitle} (${safeEnvelopeId})`
      : safeSopTitle !== ADF_EMPTY_PLACEHOLDER
        ? safeSopTitle
        : safeEnvelopeId;
  const requestedAmps = formatAmps(params.requestedLoadMa);
  const maxAmps = formatAmps(params.maxCurrentMa);
  const loadSummary =
    requestedAmps !== ADF_EMPTY_PLACEHOLDER && maxAmps !== ADF_EMPTY_PLACEHOLDER
      ? `${requestedAmps} / Max ${maxAmps}`
      : requestedAmps !== ADF_EMPTY_PLACEHOLDER
        ? requestedAmps
        : maxAmps;
  const evaluatedIso = Number.isFinite(params.evaluatedAtUtc)
    ? new Date(params.evaluatedAtUtc).toISOString()
    : ADF_EMPTY_PLACEHOLDER;

  return {
    version: 1,
    type: 'doc',
    content: [
      adfParagraph(
        adfText(`${AUTO_GUARD_MARKER} `, [{ type: 'strong' }]),
        adfText(
          `Official LOTO Clearance & Permit-to-Work Certificate issued for ${safeIssueKey} — `
        ),
        adfText(safePermitNumber, [{ type: 'code' }]),
        adfText(' (Verdict: '),
        adfText('CLEAR_TO_ENERGIZE', [{ type: 'code' }]),
        adfText(').')
      ),
      {
        type: 'table',
        attrs: {
          isNumberColumnEnabled: false,
          layout: 'default',
        },
        content: [
          {
            type: 'tableRow',
            content: [
              adfHeaderCell('Certificate Field'),
              adfHeaderCell('Verified Value'),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Permit-to-Work ID'),
              adfDataCell(safePermitNumber, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Safety Verdict'),
              adfDataCell('CLEAR_TO_ENERGIZE', true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Operating Envelope'),
              adfDataCell(envelopeSummary, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Authorized SOP Revision'),
              adfDataCell(sopVersionLabel, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Authorized Load vs Max'),
              adfDataCell(loadSummary, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('Evaluated & Issued (UTC)'),
              adfDataCell(evaluatedIso, true),
            ],
          },
          {
            type: 'tableRow',
            content: [
              adfDataCell('SHA-256 Digest'),
              adfDataCell(safeSha256, true),
            ],
          },
        ],
      },
    ],
  };
}

export function hasEmptyAdfTextNode(adfInput: unknown): boolean {
  if (typeof adfInput !== 'object' || adfInput === null) {
    return false;
  }
  if (Array.isArray(adfInput)) {
    return adfInput.some((child) => hasEmptyAdfTextNode(child));
  }
  const record = adfInput as Record<string, unknown>;
  if (record.type === 'text') {
    return (
      typeof record.text !== 'string' || record.text.trim().length === 0
    );
  }
  if (Array.isArray(record.content)) {
    return record.content.some((child) => hasEmptyAdfTextNode(child));
  }
  return false;
}

export function extractNonGuardJiraCommentText(
  commentContainer: unknown,
  autoGuardMarker = '[INTERLOCKFORGE-AUTO-GUARD]'
): string {
  if (commentContainer === null || commentContainer === undefined) {
    return '';
  }

  const commentObj =
    typeof commentContainer === 'object' && !Array.isArray(commentContainer)
      ? (commentContainer as Record<string, unknown>)
      : undefined;

  const rawCommentsList = Array.isArray(commentObj?.comments)
    ? commentObj.comments
    : Array.isArray(commentContainer)
      ? commentContainer
      : null;

  if (rawCommentsList) {
    return rawCommentsList
      .map((c: unknown) => {
        const cRec =
          c && typeof c === 'object'
            ? (c as Record<string, unknown>)
            : undefined;
        return extractPlainTextFromAdf(cRec?.body ?? c).trim();
      })
      .filter(
        (txt: string) =>
          txt.length > 0 &&
          (autoGuardMarker.length === 0 || !txt.includes(autoGuardMarker))
      )
      .join('\n');
  }

  if (commentObj && 'comments' in commentObj) {
    return '';
  }

  const singleText = extractPlainTextFromAdf(
    commentObj?.body ?? commentContainer
  ).trim();
  if (
    singleText.length === 0 ||
    (autoGuardMarker.length > 0 && singleText.includes(autoGuardMarker))
  ) {
    return '';
  }
  return singleText;
}

export function mergeAndBoundUntrustedSegments(
  segments: ReadonlyArray<unknown>,
  maxChars = 8192
): string {
  const seen = new Set<string>();
  const flagged: string[] = [];
  const clean: string[] = [];

  for (const raw of segments) {
    if (typeof raw !== 'string') {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      if (detectPromptInjection('', trimmed).detected) {
        flagged.push(trimmed);
      } else {
        clean.push(trimmed);
      }
    }
  }

  return [...flagged, ...clean].join('\n').slice(0, maxChars);
}
