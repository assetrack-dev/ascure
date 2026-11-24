/**
 * Pole data checks (owner ask 2026-11-24) — soft WARNINGS on one pole's
 * checklist answers, shared by the phone (before submit) and the office
 * (Site Visit linked assets) so both flag exactly the same poles:
 *
 *  - NO_CABLE_DATA: the checklist carries cable-count items (PENGALIR:
 *    "Cable 185 Nmp", "Cable 95 Nmp", 3x16, 1x16, PVC 9064/7083/7044,
 *    BARE 7173/7122) but none of them holds a count above 0. Every pole
 *    carries some conductor, so an all-blank cable block is a missed input.
 *  - CATATAN_NO_DEFECT: the Catatan/Catitan remark is filled but the pole
 *    has no defect — usually a defect written as a note instead of ticked.
 *    A bare span marker (P2P / UG) is not a remark for this check.
 *
 * Warnings never block anything. Matching is by NORMALIZED label/key (upper
 * case, non-alphanumerics stripped), the same way the route drawing
 * (api network.service ROUTE_DRAWING_PATTERNS) classifies cable items, because
 * prod templates were created through different paths and their keys differ.
 */

export type PoleDataWarningCode = 'NO_CABLE_DATA' | 'CATATAN_NO_DEFECT';

export interface PoleDataWarning {
  code: PoleDataWarningCode;
  /** Short label for a chip. */
  label: string;
  /** One sentence on what to check. */
  message: string;
}

export const POLE_DATA_WARNING_LABELS: Record<PoleDataWarningCode, string> = {
  NO_CABLE_DATA: 'No cable data',
  CATATAN_NO_DEFECT: 'Catatan, no defect',
};

const POLE_DATA_WARNING_MESSAGES: Record<PoleDataWarningCode, string> = {
  NO_CABLE_DATA: 'No cable count was entered (ABC / PVC / BARE) for this pole.',
  CATATAN_NO_DEFECT:
    'Catatan is filled but no defect is ticked — check whether the note describes a defect.',
};

/** Cable-count items (keep in step with ROUTE_DRAWING_PATTERNS in the API). */
const CABLE_ITEM_PATTERNS: RegExp[] = [
  /(CABLE|ABC).*185|185.*NMP/,
  /(CABLE|ABC).*95(?!.*BARE)|95.*NMP/,
  /3X16/,
  /1X16/,
  /9064/,
  /7083/,
  /7044/,
  /7173/,
  /7122/,
];

/** The remark field, by exact normalized label (NOT "CATATAN CABLE"). */
const CATATAN_KEYS = new Set(['CATITAN', 'CATATAN', 'CATATANREMARK']);

export function normalizeChecklistText(value: string | null | undefined): string {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

/** True for a cable-count checklist item, by its key and/or label. */
export function isCableCountItem(item: { key?: string | null; label?: string | null }): boolean {
  const haystack = `${normalizeChecklistText(item.key)} ${normalizeChecklistText(item.label)}`;
  return CABLE_ITEM_PATTERNS.some((pattern) => pattern.test(haystack));
}

/** True for the Catatan / Catitan remark item, by its label (or key). */
export function isCatatanItem(item: { key?: string | null; label?: string | null }): boolean {
  return (
    CATATAN_KEYS.has(normalizeChecklistText(item.label)) ||
    CATATAN_KEYS.has(normalizeChecklistText(item.key))
  );
}

/** Catatan values that classify the span rather than describe a problem
 *  (P2P / UG = underground span, the office's own Catatan edits) — never a
 *  "should this be a defect?" case. */
const SPAN_MARKER_CATATAN = new Set(['P2P', 'UG']);

function hasRemark(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.some(hasRemark);
  const text = String(value).trim();
  if (text === '' || text === '-') return false;
  return !SPAN_MARKER_CATATAN.has(normalizeChecklistText(text));
}

function positiveCount(value: unknown): boolean {
  if (value == null || value === '') return false;
  const parsed = Number(String(value).replace(',', '.'));
  return Number.isFinite(parsed) && parsed > 0;
}

export interface PoleDataCheckInput {
  /** The checklist items the pole's template carries (all of them). */
  items: Array<{ key?: string | null; label?: string | null }>;
  /** Look up the pole's recorded answer for one of those items. */
  valueOf: (item: { key?: string | null; label?: string | null }) => unknown;
  /** Whether the pole has at least one defect. */
  hasDefect: boolean;
}

/**
 * Warnings for one pole. A check only runs when the template has the items it
 * needs, so a checklist without cable items (or without Catatan) never warns.
 */
export function checkPoleData(input: PoleDataCheckInput): PoleDataWarning[] {
  const warnings: PoleDataWarning[] = [];
  const cableItems = input.items.filter(isCableCountItem);
  if (cableItems.length > 0 && !cableItems.some((item) => positiveCount(input.valueOf(item)))) {
    warnings.push(makeWarning('NO_CABLE_DATA'));
  }
  const catatan = input.items.filter(isCatatanItem);
  if (!input.hasDefect && catatan.some((item) => hasRemark(input.valueOf(item)))) {
    warnings.push(makeWarning('CATATAN_NO_DEFECT'));
  }
  return warnings;
}

function makeWarning(code: PoleDataWarningCode): PoleDataWarning {
  return {
    code,
    label: POLE_DATA_WARNING_LABELS[code],
    message: POLE_DATA_WARNING_MESSAGES[code],
  };
}
