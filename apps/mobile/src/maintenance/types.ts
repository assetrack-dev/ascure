/**
 * Shapes of the contractor "my work" API (GET /maintenance-work[/:siteVisitId])
 * — docs/PLAN-maintenance-flow.md §7.1. Cached whole so the crew can work
 * offline; local (not yet synced) repair actions are overlaid on top.
 */
export type WorkState = 'TODO' | 'IN_PROGRESS' | 'SUBMITTED' | 'CLOSED';
export type WorkCounts = Record<WorkState, number>;
export type RepairStage = 'BEFORE' | 'DURING' | 'AFTER';
export type MaintenanceCategory = 'RENTIS' | 'CAT_TIANG' | 'SELENGGARAAN';
export type WorkRole = 'MANAGER' | 'SUPERVISOR' | 'TECHNICIAN';

export type WorkPackageSummary = {
  siteVisitId: string;
  pencawangName: string | null;
  pencawangCode: string | null;
  mainhead: { id: string; name: string } | null;
  cycleNumber: number | null;
  dueDate: string | null;
  notes: string | null;
  categories: MaintenanceCategory[];
  poleCount: number;
  emergencyCount: number;
  counts: WorkCounts;
  center: { latitude: number; longitude: number } | null;
};

export type WorkPackageList = {
  role: WorkRole;
  packages: WorkPackageSummary[];
};

export type WorkPhoto = { id: string; url: string; takenAt: string; sizeBytes?: number | null };

/** A survey photo of the whole pole, to recognise it on site (§14; absent in older packs). */
export type PolePhoto = { id: string; url: string; label: string | null; sizeBytes?: number | null };

export type WorkKejanggalan = {
  id: string;
  label: string;
  remark: string | null;
  severity: string;
  isEmergency: boolean;
  category: MaintenanceCategory;
  state: WorkState;
  lifecycleStatus: string | null;
  resolutionOutcome: string | null;
  cannotRepair: boolean;
  maintenanceNotes: string | null;
  submittedAt: string | null;
  team: { id: string; name: string } | null;
  sentBackReason: string | null;
  dueDate: string | null;
  surveyedAt: string | null;
  surveyPhotos: Array<{ id: string; url: string; sizeBytes?: number | null }>;
  photos: Record<RepairStage, WorkPhoto[]>;
  /** Added during maintenance, not in the survey (plan §13). */
  isNewFinding?: boolean;
  addedBy?: string | null;
  addedAt?: string | null;
  /** A manager of the company may delete this finding until TNB verifies. Absent in older packs. */
  canDelete?: boolean;
  /** TNB feedback #1 — materials used for the repair (absent in older packs). */
  materials?: MaterialLine[];
  /** Plan §20 (P2): the kind of repair done (Rentis: KAEDAH LAZIM …). */
  repairMethod?: { id: string; label: string | null; note: string | null } | null;
  /** Plan §20 (P1): photos may still be fixed (until TNB verifies). Absent in older packs. */
  canCorrect?: boolean;
};

/** A kind of repair (plan §20, P2), shipped with the pack for "Mark done" offline. */
export type RepairMethod = {
  id: string;
  category: MaintenanceCategory;
  code: string;
  label: string;
  /** "Lain-lain": the crew must also describe the work. */
  requiresNote: boolean;
};

/** One TNB material ("LIST BARANG IMBANGAN TNB — SAVR"). */
export type MaterialCatalogItem = {
  id: string;
  catalogueNo: string;
  description: string;
  unit: string;
};

/** A material used on one Kejanggalan. */
export type MaterialLine = {
  materialId: string;
  catalogueNo: string;
  description: string;
  unit: string;
  quantity: number;
};

/** Countable units take whole numbers; M / KG may carry decimals (mirrors the API). */
export const WHOLE_UNITS = new Set(['EA', 'UNT', 'SET']);

export type WorkPole = {
  assetId: string;
  assetCode: string;
  refCode: string | null;
  noTiangLama: string | null;
  latitude: number | null;
  longitude: number | null;
  counts: WorkCounts;
  photos?: PolePhoto[];
  kejanggalan: WorkKejanggalan[];
  /** Plan §20 (P3): the crew may correct No Tiang Lama (unverified work here). */
  canEditNoTiangLama?: boolean;
};

export type WorkPackageDetail = {
  role: WorkRole;
  siteVisitId: string;
  pencawangName: string | null;
  pencawangCode: string | null;
  mainhead: { id: string; name: string } | null;
  counts: WorkCounts;
  poles: WorkPole[];
  /** §13 — poles this crew may add a new Kejanggalan on (absent in packs cached by older builds). */
  surveyedPoles?: SurveyedPole[];
  /** §13 — per checklist template, the items that can carry a Kejanggalan. */
  findingTemplates?: Array<{ templateId: string; items: FindingItem[] }>;
  /** TNB feedback #1 — the materials list, shipped with the pack so it works offline. */
  materialCatalog?: MaterialCatalogItem[];
  /** Plan §20 (P2) — kinds of repair per work type (absent in older packs). */
  repairMethods?: RepairMethod[];
  generatedAt: string;
};

export type SurveyedPole = {
  assetId: string;
  assetCode: string;
  refCode: string | null;
  noTiangLama: string | null;
  latitude: number | null;
  longitude: number | null;
  templateId: string;
  photos?: PolePhoto[];
  /** Work types this crew may add on this pole. */
  categories: MaintenanceCategory[];
};

export type FindingOption = { value: string; label: string; severity: string };

export type FindingItem = {
  templateItemId: string;
  label: string;
  section: string | null;
  category: MaintenanceCategory;
  severity: string;
  inputType: string;
  /** Empty for a yes/no item — adding it IS the defect answer. */
  options: FindingOption[];
};

export const CATEGORY_LABEL: Record<MaintenanceCategory, string> = {
  RENTIS: 'Rentis',
  CAT_TIANG: 'Cat tiang',
  SELENGGARAAN: 'Selenggaraan',
};

export const STAGE_LABEL: Record<RepairStage, string> = {
  BEFORE: 'Before',
  DURING: 'During',
  AFTER: 'After',
};

export const STATE_LABEL: Record<WorkState, string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  SUBMITTED: 'Submitted',
  CLOSED: 'Closed',
};
