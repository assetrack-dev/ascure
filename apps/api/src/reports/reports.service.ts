import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  DefectLifecycleStatus,
  DefectStatus,
  DefectTimelineEventType,
  FeederKind,
  InspectionCompletionStatus,
  InspectionItemInputType,
  InspectionItemResultValue,
  OperationalScope,
  Prisma,
  SiteVisitStatus,
  SurveyLifecycleStatus,
  UserRole,
} from '@prisma/client';
import { stream, Workbook, Worksheet } from 'exceljs';
import { PassThrough } from 'stream';
import { resolveCanReport } from '../common/authorization/reporting-actor';
import { buildScopeContext } from '../common/authorization/scope-context';
import { isCannotRepairOutcome } from '../common/authorization/maintenance-closure';
import { siteVisitOversightWhere } from '../common/authorization/site-visit-scope';
import { normalizeTemplateSelectOptions } from '../templates/template-builder.constants';
import { RequestUser } from '../common/interfaces/request-user.interface';
import {
  canonicalizeSavtRouteCode,
  deriveDisplayStatus,
  DISPLAY_STATUS_LABEL,
  type DisplayStatus,
} from '@ascure/shared-utils';
import {
  DEFAULT_OPERATIONAL_SCOPE,
  inferOperationalScopeFromAssetTypeCode,
} from '../common/operational-scope';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import {
  buildMasterlistFilename,
  buildMasterlistWorkbook,
  type MasterlistRawValue,
  type MasterlistRow,
} from './savr-masterlist';
import { SURVEY_ITEM_RESULT_WHERE } from '../common/survey-item-results';
import {
  parseSavtRouteKey,
  savtRouteKey,
  savtSpanFlagText,
  type SavtSpan,
  type SavtSpanSummary,
} from '../common/savt-spans';
import {
  loadSavtFeederSpans,
  savtFeederLookupKey,
  savtFeederOwnerOf,
} from '../common/savt-spans.loader';

const UPLOADS_URL_PREFIX = '/uploads';

/**
 * Only inspections the system's own screens show: SUBMITTED, or sent back for
 * re-inspection (DRAFT again, but its captured answers still stand) — the same
 * rule as GET /assets/:id. Without this filter the exports also pull true
 * drafts, and Postgres sorts their NULL submittedAt FIRST on `submittedAt:
 * desc`, so the "one row per asset, first wins" pick exports a draft's
 * empty/partial row instead of the pole's submitted inspection.
 */
/** Inspections whose answers are loaded per round-trip by the bulk checklist
 *  export (phase 2) — bounds memory regardless of how many Pencawang are picked. */
const BULK_CHECKLIST_CHUNK = 500;

const EXPORTABLE_INSPECTION_WHERE = {
  OR: [
    { completionStatus: InspectionCompletionStatus.SUBMITTED },
    { reinspectionRequestedAt: { not: null } },
  ],
} satisfies Prisma.InspectionWhereInput;

// Lifecycle stages where the field work is done (submitted for / past review).
const FIELD_DONE_LIFECYCLE = new Set<SurveyLifecycleStatus>([
  SurveyLifecycleStatus.RONDAAN_SELESAI,
  SurveyLifecycleStatus.PINDAAN_SELESAI,
  SurveyLifecycleStatus.DISAHKAN_PENGURUS,
  SurveyLifecycleStatus.LAPORAN_SELESAI,
  SurveyLifecycleStatus.ARKIB,
]);

/**
 * When the crew finished the visit — the Reports page's "Completed" column/sort.
 * completedAt (Complete Visit), else a legacy COMPLETED visit's endedAt — the
 * Site Visits page's rule. A DC/manager send-back clears both stamps, and a
 * survey can move on past review without them being re-set, so a visit whose
 * lifecycle says the field work is done falls back to its review/report stamps.
 * Null while the survey is still open (in progress or being amended).
 */
function visitCompletedAt(visit: {
  status: SiteVisitStatus;
  lifecycleStatus: SurveyLifecycleStatus | null;
  completedAt: Date | null;
  endedAt: Date | null;
  rondaanSelesaiAt: Date | null;
  laporanSelesaiAt: Date | null;
  archivedAt: Date | null;
}): Date | null {
  const stamped =
    visit.completedAt ??
    (visit.status === SiteVisitStatus.COMPLETED ? visit.endedAt : null);
  if (stamped) return stamped;
  if (visit.lifecycleStatus && FIELD_DONE_LIFECYCLE.has(visit.lifecycleStatus)) {
    return visit.rondaanSelesaiAt ?? visit.laporanSelesaiAt ?? visit.archivedAt;
  }
  return null;
}

/**
 * The inspection's ORIGINAL field date (owner rule 2026-09-08, everywhere a
 * pole row carries a date): createdAt, never the amendable submittedAt — a
 * resubmit after a DC send-back reuses the SAME row and overwrites submittedAt
 * with the amendment time, so submittedAt-based dates drift forward. Defensive
 * min in case a legacy row's submittedAt somehow precedes its createdAt.
 */
function firstInspectionDate(inspection: {
  createdAt: Date;
  submittedAt: Date | null;
}): Date {
  return inspection.submittedAt && inspection.submittedAt < inspection.createdAt
    ? inspection.submittedAt
    : inspection.createdAt;
}

/**
 * Per asset, the inspection with the EARLIEST field-collection date. The
 * checklist exports print one row per asset from its LATEST inspection, but
 * the DATE and INSPECTOR columns credit the first collection of the pole —
 * a re-inspection must not reassign the original surveyor's productivity or
 * shift the pole to a later day (later changes show in the PINDAAN columns).
 * (Explicit date comparison rather than "last of the newest-first list":
 * a NULL submittedAt sorts first under DESC, so list order alone can lie.)
 */
function pickFirstInspectionByAsset<
  T extends { assetId: string; createdAt: Date; submittedAt: Date | null },
>(inspections: T[]): Map<string, T> {
  const firstByAsset = new Map<string, T>();
  for (const insp of inspections) {
    const prev = firstByAsset.get(insp.assetId);
    if (!prev || firstInspectionDate(insp) < firstInspectionDate(prev)) {
      firstByAsset.set(insp.assetId, insp);
    }
  }
  return firstByAsset;
}

/**
 * The pole row's amendment stamp — filled ONLY when the recorded answers
 * changed after the first submission (a resubmit after a send-back/amend, or
 * an office checklist edit), so a blank cell means "never amended" and a
 * filled one is the flag (owner call 2026-09-08). Tracked rows carry
 * who+when in lastAmendedAt/lastAmendedBy; rows predating the tracking
 * columns fall back to day-level inference (submittedAt on a later MYT day
 * than the original field date can only come from a resubmit — historical
 * OFFICE edits are invisible to the fallback, and the editor is unknown).
 */
function amendmentInfo(inspection: {
  createdAt: Date;
  submittedAt: Date | null;
  lastAmendedAt: Date | null;
  lastAmendedBy: { name: string | null } | null;
}): { at: Date | null; by: string } {
  if (inspection.lastAmendedAt) {
    return {
      at: inspection.lastAmendedAt,
      by: inspection.lastAmendedBy?.name ?? '',
    };
  }
  const firstDay = formatDate(firstInspectionDate(inspection));
  if (inspection.submittedAt && formatDate(inspection.submittedAt) !== firstDay) {
    return { at: inspection.submittedAt, by: '' };
  }
  return { at: null, by: '' };
}

/** Trailing header pair every checklist layout appends AFTER its item columns
 *  (never between — the SAVR fixed layout is a verbatim client format). */
const AMENDMENT_HEADERS = ['Amended (MYT)', 'Amended By'];

/** The row cells matching AMENDMENT_HEADERS — both blank = never amended. */
function amendmentCells(
  inspection: Parameters<typeof amendmentInfo>[0],
): string[] {
  const { at, by } = amendmentInfo(inspection);
  return [at ? formatDateTime(at) : '', by];
}

// The stable Pencawang ref code is `<Mainhead.code><4-digit running number>`.
const MAX_PENCAWANG_REFCODE_SEQ = 9999;

/** Split a ref code into prefix + numeric suffix ("KTN0007" -> {prefix:"KTN", seq:7}). */
function parsePencawangRefCode(
  refCode: string | null,
): { prefix: string; seq: number } | null {
  if (!refCode) {
    return null;
  }
  const match = /^(.+?)(\d{4})$/.exec(refCode);
  if (!match) {
    return null;
  }
  const seq = Number.parseInt(match[2], 10);
  if (!Number.isFinite(seq)) {
    return null;
  }
  return { prefix: match[1], seq };
}

// Defect statuses that no longer count as "open" for the asset summary rollup.
const CLOSED_DEFECT_STATUSES: ReadonlySet<DefectStatus> = new Set([
  DefectStatus.RESOLVED,
  DefectStatus.CLOSED,
]);

const inspectionInclude = {
  asset: {
    select: {
      id: true,
      assetCode: true,
      name: true,
      status: true,
      latitude: true,
      longitude: true,
      assetType: { select: { code: true, name: true } },
    },
  },
  siteVisit: {
    select: {
      id: true,
      status: true,
      visitType: true,
      startedAt: true,
      completedAt: true,
      pencawangCode: true,
      pencawangName: true,
    },
  },
  template: { select: { id: true, name: true, version: true } },
  createdBy: { select: { id: true, name: true, email: true } },
  itemResults: {
    where: SURVEY_ITEM_RESULT_WHERE,
    orderBy: { createdAt: 'asc' },
    include: {
      defect: {
        select: {
          id: true,
          status: true,
          severity: true,
          lifecycleStatus: true,
          resolutionOutcome: true,
          actionRemark: true,
          dueDate: true,
          resolvedAt: true,
          closedAt: true,
          createdAt: true,
          assignedToUser: { select: { name: true } },
          assignedToTeam: { select: { name: true } },
          verifiedByUser: { select: { name: true } },
          evidenceImages: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              fileName: true,
              url: true,
              storageKey: true,
              evidenceType: true,
              note: true,
              latitude: true,
              longitude: true,
              timestamp: true,
              createdAt: true,
            },
          },
        },
      },
    },
  },
  results: {
    include: {
      templateItem: {
        select: { key: true, label: true, inputType: true, sortOrder: true },
      },
    },
  },
  inspectionImages: {
    orderBy: { createdAt: 'asc' },
  },
  images: {
    select: {
      id: true,
      fileName: true,
      url: true,
      storageKey: true,
      inspectionResultId: true,
      createdAt: true,
    },
  },
} satisfies Prisma.InspectionInclude;

type SubstationSummary = {
  id: string;
  code: string;
  name: string;
  location: string | null;
};

type AssetRecord = Prisma.AssetGetPayload<{
  include: { assetType: { select: { code: true; name: true } } };
}>;

type InspectionRecord = Prisma.InspectionGetPayload<{
  include: typeof inspectionInclude;
}>;

type InspectionResultRecord = InspectionRecord['results'][number];

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
  ) {}

  private async assertCanReport(user: RequestUser): Promise<void> {
    const allowed = await resolveCanReport(this.usersService, user);

    if (!allowed) {
      throw new ForbiddenException(
        'REPORTING capability is required to access reports.',
      );
    }
  }

  // Crew performance is a manager function (monitor + pay own crew), gated by
  // role rather than the REPORTING capability.
  private assertCanViewCrewPerformance(user: RequestUser) {
    if (user.role === UserRole.ADMIN || user.role === UserRole.MANAGER) {
      return;
    }
    throw new ForbiddenException(
      'Only a manager or administrator can view crew performance.',
    );
  }

  // Reporting day boundaries use UTC+8 (Malaysia), matching the daily dashboard.
  private static readonly CREW_PERF_OFFSET_MIN = 480;

  private crewPerfDateKey(date: Date): string {
    const shifted = new Date(
      date.getTime() + ReportsService.CREW_PERF_OFFSET_MIN * 60_000,
    );
    return shifted.toISOString().slice(0, 10);
  }

  private resolvePerformancePeriod(fromInput?: string, toInput?: string) {
    const offsetMs = ReportsService.CREW_PERF_OFFSET_MIN * 60_000;
    const parseDay = (value: string): number | null => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
      if (!match) {
        return null;
      }
      return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    };

    if (fromInput && toInput) {
      const from = parseDay(fromInput);
      const to = parseDay(toInput);
      if (from == null || to == null || to < from) {
        throw new BadRequestException(
          'Provide a valid from/to date range (YYYY-MM-DD).',
        );
      }
      return {
        start: new Date(from - offsetMs),
        end: new Date(to + 24 * 60 * 60 * 1000 - offsetMs),
        label: `${fromInput} to ${toInput}`,
      };
    }

    // Default: the current calendar month (UTC+8).
    const nowShifted = new Date(Date.now() + offsetMs);
    const year = nowShifted.getUTCFullYear();
    const month = nowShifted.getUTCMonth();
    return {
      start: new Date(Date.UTC(year, month, 1) - offsetMs),
      end: new Date(Date.UTC(year, month + 1, 1) - offsetMs),
      label: `${year}-${String(month + 1).padStart(2, '0')}`,
    };
  }

  /**
   * Per-user output over a period (default: this month, UTC+8). Scope is the
   * READ-ONLY oversight variant: a plain MANAGER still sees exactly their own
   * company's crew, but a MAIN_CONTRACTOR manager also sees the crews of its
   * active subcontractor subtree (monitoring the work it delegated — same
   * widening as the dashboard/map, ADR 0002). Each row carries the surveyor's
   * company so a main contractor can tell contractors apart. The headline pay
   * metric is distinct assets inspected; supporting columns are submitted
   * inspections, distinct visits, and active days.
   */
  async aggregateCrewPerformance(
    user: RequestUser,
    fromInput?: string,
    toInput?: string,
  ) {
    this.assertCanViewCrewPerformance(user);
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const ctx = await buildScopeContext(this.prisma, user);

    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        completionStatus: InspectionCompletionStatus.SUBMITTED,
        submittedAt: { gte: start, lt: end },
        siteVisit: siteVisitOversightWhere(user, ctx),
      },
      select: {
        assetId: true,
        siteVisitId: true,
        createdByUserId: true,
        submittedAt: true,
        operationalScope: true,
        siteVisit: { select: { operationalScope: true } },
      },
    });

    type Aggregate = {
      assets: Set<string>;
      visits: Set<string>;
      days: Set<string>;
      inspections: number;
    };
    const byUser = new Map<string, Aggregate>();
    for (const row of inspections) {
      let aggregate = byUser.get(row.createdByUserId);
      if (!aggregate) {
        aggregate = {
          assets: new Set(),
          visits: new Set(),
          days: new Set(),
          inspections: 0,
        };
        byUser.set(row.createdByUserId, aggregate);
      }
      aggregate.assets.add(row.assetId);
      aggregate.visits.add(row.siteVisitId);
      aggregate.inspections += 1;
      if (row.submittedAt) {
        aggregate.days.add(this.crewPerfDateKey(row.submittedAt));
      }
    }

    const userIds = Array.from(byUser.keys());
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            team: { select: { name: true, code: true } },
            organization: { select: { id: true, name: true } },
          },
        })
      : [];
    const userById = new Map(users.map((row) => [row.id, row]));

    const rows = userIds
      .map((id) => {
        const record = userById.get(id);
        const aggregate = byUser.get(id)!;
        return {
          userId: id,
          name: record?.name?.trim() || record?.email || 'Unknown user',
          email: record?.email ?? null,
          role: record?.role ?? null,
          teamName:
            record?.team?.name?.trim() || record?.team?.code?.trim() || null,
          companyName: record?.organization?.name?.trim() || null,
          companyId: record?.organization?.id ?? null,
          assetsInspected: aggregate.assets.size,
          submittedInspections: aggregate.inspections,
          visits: aggregate.visits.size,
          activeDays: aggregate.days.size,
        };
      })
      .sort(
        (left, right) =>
          right.assetsInspected - left.assetsInspected ||
          left.name.localeCompare(right.name),
      );

    // Plan §19: Company → survey scope → team (credit = the surveyor's company
    // + team, like the leaderboard).
    type Node = { assets: Set<string>; inspections: number; surveyors: Set<string>; days: Set<string> };
    const node = (): Node => ({ assets: new Set(), inspections: 0, surveyors: new Set(), days: new Set() });
    const companiesTree = new Map<
      string,
      { id: string | null; name: string; total: Node; scopes: Map<string, { total: Node; teams: Map<string, Node> }> }
    >();
    for (const row of inspections) {
      const record = userById.get(row.createdByUserId);
      const companyKey = record?.organization?.id ?? 'none';
      let company = companiesTree.get(companyKey);
      if (!company) {
        company = {
          id: record?.organization?.id ?? null,
          name: record?.organization?.name?.trim() || 'No company',
          total: node(),
          scopes: new Map(),
        };
        companiesTree.set(companyKey, company);
      }
      const scopeKey = row.operationalScope ?? row.siteVisit?.operationalScope ?? 'OTHER';
      let scope = company.scopes.get(scopeKey);
      if (!scope) {
        scope = { total: node(), teams: new Map() };
        company.scopes.set(scopeKey, scope);
      }
      const teamName = record?.team?.name?.trim() || record?.team?.code?.trim() || 'No team';
      let team = scope.teams.get(teamName);
      if (!team) {
        team = node();
        scope.teams.set(teamName, team);
      }
      for (const target of [company.total, scope.total, team]) {
        target.assets.add(row.assetId);
        target.inspections += 1;
        target.surveyors.add(row.createdByUserId);
        if (row.submittedAt) target.days.add(this.crewPerfDateKey(row.submittedAt));
      }
    }
    const view = (value: Node) => ({
      assetsInspected: value.assets.size,
      submittedInspections: value.inspections,
      surveyors: value.surveyors.size,
      activeDays: value.days.size,
    });
    const byPoles = (left: { assetsInspected: number; name: string }, right: { assetsInspected: number; name: string }) =>
      right.assetsInspected - left.assetsInspected || left.name.localeCompare(right.name);
    const tree = [...companiesTree.values()]
      .map((company) => ({
        companyId: company.id,
        name: company.name,
        ...view(company.total),
        scopes: [...company.scopes.entries()]
          .map(([scope, value]) => ({
            scope,
            name: scope,
            ...view(value.total),
            teams: [...value.teams.entries()].map(([name, team]) => ({ name, ...view(team) })).sort(byPoles),
          }))
          .sort(byPoles),
      }))
      .sort(byPoles);

    return {
      period: label,
      from: start.toISOString(),
      to: end.toISOString(),
      tree,
      totalAssetsInspected: rows.reduce(
        (total, row) => total + row.assetsInspected,
        0,
      ),
      users: rows,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * One crew member's day-by-day output over a period (default: this month,
   * UTC+8) — the drill-down behind a leaderboard row. Same scoping and the
   * same submittedAt day-bucketing as {@link aggregateCrewPerformance}, so the
   * days always sum back to that row's month figures. Days with no output are
   * omitted (the client renders them as gaps — that IS the attendance view).
   */
  async aggregateCrewPerformanceDaily(
    user: RequestUser,
    userId: string,
    fromInput?: string,
    toInput?: string,
  ) {
    this.assertCanViewCrewPerformance(user);
    if (!userId) {
      throw new BadRequestException('userId is required.');
    }
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    // Oversight scope, same as the leaderboard — a main contractor drilling
    // into a subcontractor's surveyor must see the same days the row counted.
    const ctx = await buildScopeContext(this.prisma, user);

    const [subject, inspections] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: userId, tenantId: user.tenantId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          team: { select: { name: true, code: true } },
          organization: { select: { name: true } },
        },
      }),
      this.prisma.inspection.findMany({
        where: {
          tenantId: user.tenantId,
          createdByUserId: userId,
          completionStatus: InspectionCompletionStatus.SUBMITTED,
          submittedAt: { gte: start, lt: end },
          siteVisit: siteVisitOversightWhere(user, ctx),
        },
        select: {
          assetId: true,
          siteVisitId: true,
          submittedAt: true,
        },
      }),
    ]);

    type DayAggregate = {
      assets: Set<string>;
      visits: Set<string>;
      inspections: number;
    };
    const byDay = new Map<string, DayAggregate>();
    for (const row of inspections) {
      if (!row.submittedAt) {
        continue;
      }
      const key = this.crewPerfDateKey(row.submittedAt);
      let aggregate = byDay.get(key);
      if (!aggregate) {
        aggregate = { assets: new Set(), visits: new Set(), inspections: 0 };
        byDay.set(key, aggregate);
      }
      aggregate.assets.add(row.assetId);
      aggregate.visits.add(row.siteVisitId);
      aggregate.inspections += 1;
    }

    const days = [...byDay.entries()]
      .map(([date, aggregate]) => ({
        date,
        assets: aggregate.assets.size,
        inspections: aggregate.inspections,
        visits: aggregate.visits.size,
      }))
      .sort((left, right) => left.date.localeCompare(right.date));

    // The period's distinct-asset total (a pole re-inspected on two days counts
    // once here, like the leaderboard row — the sum of the day bars can exceed it).
    const totalAssets = new Set(inspections.map((row) => row.assetId)).size;

    return {
      userId,
      name: subject?.name?.trim() || subject?.email || 'Unknown user',
      email: subject?.email ?? null,
      role: subject?.role ?? null,
      teamName: subject?.team?.name?.trim() || subject?.team?.code?.trim() || null,
      companyName: subject?.organization?.name?.trim() || null,
      period: label,
      from: start.toISOString(),
      to: end.toISOString(),
      totalAssets,
      totalInspections: inspections.length,
      activeDays: days.length,
      days,
      generatedAt: new Date().toISOString(),
    };
  }

  /** XLSX export of {@link aggregateCrewPerformance} (the manager's pay sheet). */
  async buildCrewPerformance(
    user: RequestUser,
    fromInput?: string,
    toInput?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.aggregateCrewPerformance(user, fromInput, toInput);

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet('CREW PERFORMANCE');
    sheet.addRow([`Crew performance — ${data.period}`]);
    sheet.addRow([]);
    const header = sheet.addRow([
      'No',
      'Name',
      'Email',
      'Role',
      'Company',
      'Team',
      'Assets Inspected',
      'Submitted Inspections',
      'Visits',
      'Active Days',
    ]);
    header.font = { bold: true };

    data.users.forEach((row, index) => {
      sheet.addRow([
        index + 1,
        row.name,
        row.email ?? '',
        row.role ?? '',
        row.companyName ?? '',
        row.teamName ?? '',
        row.assetsInspected,
        row.submittedInspections,
        row.visits,
        row.activeDays,
      ]);
    });

    sheet.addRow([]);
    const totalRow = sheet.addRow([
      '',
      'TOTAL',
      '',
      '',
      '',
      '',
      data.totalAssetsInspected,
    ]);
    totalRow.font = { bold: true };

    for (let column = 1; column <= 10; column += 1) {
      sheet.getColumn(column).width =
        column === 2 || column === 3 || column === 5 ? 26 : 16;
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const filename = `crew-performance-${data.period.replace(/[^\dA-Za-z-]+/g, '_')}.xlsx`;
    return { buffer: Buffer.from(arrayBuffer), filename };
  }

  /**
   * Maintenance crew performance over a period (plan §15, J33) — credit by TEAM
   * (the crew holding the Kejanggalan: assignedToTeamId, else assignedTeamId).
   * Same audience + month as the survey leaderboard: ADMIN tenant-wide, a
   * MANAGER its own company (a Main Contractor's also its subcontractors).
   *
   * repaired      marked done in the period (cannot-repair counted apart)
   * closed        verified (closed) in the period
   * sentBack      rejected at verification in the period
   * activeDays    UTC+8 days with a repair photo or a "done" by that crew's work
   * avgHoursToDone mean assigned → done of the period's repairs
   * passRate      closed / (closed + sentBack), null when nothing was decided
   * onHand        assigned / in progress right now
   */
  async aggregateMaintenancePerformance(
    user: RequestUser,
    fromInput?: string,
    toInput?: string,
  ) {
    this.assertCanViewCrewPerformance(user);
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const period = { gte: start, lt: end };

    const orgIds = await this.maintenancePerformanceOrgIds(user);
    const scope: Prisma.DefectWhereInput = {
      inspectionItemResult: { inspection: { tenantId: user.tenantId } },
      ...(orgIds === null ? {} : { maintenanceOrganizationId: { in: orgIds } }),
      OR: [{ assignedToTeamId: { not: null } }, { assignedTeamId: { not: null } }],
    };
    const REJECTED_FROM = [
      DefectLifecycleStatus.COMPLETED,
      DefectLifecycleStatus.VERIFICATION_PENDING,
    ];

    const [defects, onHandRows] = await Promise.all([
      this.prisma.defect.findMany({
        where: {
          AND: [
            scope,
            {
              OR: [
                { maintainedAt: period },
                { closureVerifiedAt: period },
                {
                  timelineEntries: {
                    some: {
                      type: DefectTimelineEventType.STATUS_CHANGED,
                      fromLifecycleStatus: { in: REJECTED_FROM },
                      toLifecycleStatus: DefectLifecycleStatus.IN_PROGRESS,
                      createdAt: period,
                    },
                  },
                },
                {
                  evidenceImages: {
                    some: { evidenceType: { in: ['BEFORE', 'DURING', 'AFTER'] }, createdAt: period },
                  },
                },
              ],
            },
          ],
        },
        select: {
          assignedToTeamId: true,
          assignedTeamId: true,
          maintenanceCategory: true,
          assignedAt: true,
          maintainedAt: true,
          closureVerifiedAt: true,
          resolutionOutcome: true,
          // Plan §20 (P2): repaired count per kind of repair (claims).
          repairMethod: { select: { label: true } },
          timelineEntries: {
            where: {
              type: DefectTimelineEventType.STATUS_CHANGED,
              fromLifecycleStatus: { in: REJECTED_FROM },
              toLifecycleStatus: DefectLifecycleStatus.IN_PROGRESS,
              createdAt: period,
            },
            select: { createdAt: true },
          },
          evidenceImages: {
            where: { evidenceType: { in: ['BEFORE', 'DURING', 'AFTER'] }, createdAt: period },
            select: { createdAt: true },
          },
        },
      }),
      this.prisma.defect.findMany({
        where: {
          AND: [
            scope,
            {
              lifecycleStatus: {
                in: [DefectLifecycleStatus.ASSIGNED, DefectLifecycleStatus.IN_PROGRESS],
              },
            },
          ],
        },
        select: { assignedToTeamId: true, assignedTeamId: true, maintenanceCategory: true },
      }),
    ]);

    type Aggregate = {
      repaired: number;
      cannotRepair: number;
      closed: number;
      sentBack: number;
      days: Set<string>;
      hoursToDone: number[];
      onHand: number;
      /** Plan §20 (P2): repaired per kind of repair ("" = not set, Rentis only). */
      methods: Map<string, number>;
    };
    const byTeam = new Map<string, Aggregate>();
    const teamOf = (row: { assignedToTeamId: string | null; assignedTeamId: string | null }) =>
      row.assignedToTeamId ?? row.assignedTeamId;
    const aggregateOf = (teamId: string) => {
      let aggregate = byTeam.get(teamId);
      if (!aggregate) {
        aggregate = {
          repaired: 0,
          cannotRepair: 0,
          closed: 0,
          sentBack: 0,
          days: new Set(),
          hoursToDone: [],
          onHand: 0,
          methods: new Map(),
        };
        byTeam.set(teamId, aggregate);
      }
      return aggregate;
    };
    const inPeriod = (date: Date | null) => date !== null && date >= start && date < end;
    // Plan §19: the same numbers per team + work type, for the Company → work
    // type → team drill-down (keys "teamId|CATEGORY").
    const byTeamCategory = new Map<string, Aggregate>();
    const categoryOf = (row: { maintenanceCategory: string | null }) => row.maintenanceCategory ?? 'SELENGGARAAN';
    const categoryAggregateOf = (teamId: string, category: string) => {
      const key = `${teamId}|${category}`;
      let aggregate = byTeamCategory.get(key);
      if (!aggregate) {
        aggregate = { repaired: 0, cannotRepair: 0, closed: 0, sentBack: 0, days: new Set(), hoursToDone: [], onHand: 0, methods: new Map() };
        byTeamCategory.set(key, aggregate);
      }
      return aggregate;
    };

    for (const defect of defects) {
      const teamId = teamOf(defect);
      if (!teamId) continue;
      for (const aggregate of [aggregateOf(teamId), categoryAggregateOf(teamId, categoryOf(defect))]) {
        if (inPeriod(defect.maintainedAt)) {
          if (isCannotRepairOutcome(defect.resolutionOutcome)) {
            aggregate.cannotRepair += 1;
          } else {
            aggregate.repaired += 1;
            const method =
              defect.repairMethod?.label ?? (categoryOf(defect) === 'RENTIS' ? '' : null);
            if (method !== null) {
              aggregate.methods.set(method, (aggregate.methods.get(method) ?? 0) + 1);
            }
            if (defect.assignedAt && defect.maintainedAt! > defect.assignedAt) {
              aggregate.hoursToDone.push(
                (defect.maintainedAt!.getTime() - defect.assignedAt.getTime()) / 3_600_000,
              );
            }
          }
          aggregate.days.add(this.crewPerfDateKey(defect.maintainedAt!));
        }
        if (inPeriod(defect.closureVerifiedAt)) {
          aggregate.closed += 1;
        }
        aggregate.sentBack += defect.timelineEntries.length;
        for (const image of defect.evidenceImages) {
          aggregate.days.add(this.crewPerfDateKey(image.createdAt));
        }
      }
    }
    for (const row of onHandRows) {
      const teamId = teamOf(row);
      if (!teamId) continue;
      aggregateOf(teamId).onHand += 1;
      categoryAggregateOf(teamId, categoryOf(row)).onHand += 1;
    }

    const teamIds = Array.from(byTeam.keys());
    const teams = teamIds.length
      ? await this.prisma.team.findMany({
          where: { id: { in: teamIds } },
          select: {
            id: true,
            name: true,
            code: true,
            organization: { select: { id: true, name: true } },
          },
        })
      : [];
    const teamById = new Map(teams.map((team) => [team.id, team]));

    const rows = teamIds
      .map((id) => {
        const team = teamById.get(id);
        const aggregate = byTeam.get(id)!;
        const decided = aggregate.closed + aggregate.sentBack;
        return {
          teamId: id,
          teamName: team?.name?.trim() || team?.code?.trim() || 'Unknown team',
          companyName: team?.organization?.name?.trim() || null,
          companyId: team?.organization?.id ?? null,
          repaired: aggregate.repaired,
          closed: aggregate.closed,
          sentBack: aggregate.sentBack,
          cannotRepair: aggregate.cannotRepair,
          activeDays: aggregate.days.size,
          avgHoursToDone: aggregate.hoursToDone.length
            ? Math.round(
                (aggregate.hoursToDone.reduce((sum, hours) => sum + hours, 0) /
                  aggregate.hoursToDone.length) *
                  10,
              ) / 10
            : null,
          passRate: decided > 0 ? Math.round((aggregate.closed / decided) * 1000) / 10 : null,
          onHand: aggregate.onHand,
        };
      })
      .sort(
        (left, right) =>
          right.repaired - left.repaired ||
          right.closed - left.closed ||
          left.teamName.localeCompare(right.teamName),
      );

    const sum = (key: 'repaired' | 'closed' | 'sentBack' | 'cannotRepair' | 'onHand') =>
      rows.reduce((total, row) => total + row[key], 0);

    // Plan §19: Company → work type → team, each level with the same numbers.
    const merge = (parts: Aggregate[]): Aggregate => ({
      repaired: parts.reduce((total, part) => total + part.repaired, 0),
      cannotRepair: parts.reduce((total, part) => total + part.cannotRepair, 0),
      closed: parts.reduce((total, part) => total + part.closed, 0),
      sentBack: parts.reduce((total, part) => total + part.sentBack, 0),
      days: new Set(parts.flatMap((part) => [...part.days])),
      hoursToDone: parts.flatMap((part) => part.hoursToDone),
      onHand: parts.reduce((total, part) => total + part.onHand, 0),
      methods: parts.reduce((total, part) => {
        for (const [label, count] of part.methods) total.set(label, (total.get(label) ?? 0) + count);
        return total;
      }, new Map<string, number>()),
    });
    const metrics = (aggregate: Aggregate) => {
      const decided = aggregate.closed + aggregate.sentBack;
      return {
        repaired: aggregate.repaired,
        closed: aggregate.closed,
        sentBack: aggregate.sentBack,
        cannotRepair: aggregate.cannotRepair,
        activeDays: aggregate.days.size,
        avgHoursToDone: aggregate.hoursToDone.length
          ? Math.round(
              (aggregate.hoursToDone.reduce((total, hours) => total + hours, 0) / aggregate.hoursToDone.length) * 10,
            ) / 10
          : null,
        passRate: decided > 0 ? Math.round((aggregate.closed / decided) * 1000) / 10 : null,
        onHand: aggregate.onHand,
        // Plan §20 (P2): repaired per kind of repair — label null = not set yet.
        methods: [...aggregate.methods.entries()]
          .map(([label, count]) => ({ label: label || null, count }))
          .sort((left, right) => right.count - left.count),
      };
    };
    const companies = new Map<
      string,
      { id: string | null; name: string; byCategory: Map<string, Array<{ teamId: string; aggregate: Aggregate }>> }
    >();
    for (const [key, aggregate] of byTeamCategory) {
      const [teamId, category] = key.split('|');
      const organization = teamById.get(teamId)?.organization ?? null;
      const companyKey = organization?.id ?? 'none';
      let company = companies.get(companyKey);
      if (!company) {
        company = {
          id: organization?.id ?? null,
          name: organization?.name?.trim() || 'No company',
          byCategory: new Map(),
        };
        companies.set(companyKey, company);
      }
      const list = company.byCategory.get(category) ?? [];
      list.push({ teamId, aggregate });
      company.byCategory.set(category, list);
    }
    const CATEGORY_ORDER = ['RENTIS', 'CAT_TIANG', 'SELENGGARAAN'];
    const byRepaired = (left: { repaired: number; closed: number; name: string }, right: { repaired: number; closed: number; name: string }) =>
      right.repaired - left.repaired || right.closed - left.closed || left.name.localeCompare(right.name);
    const tree = [...companies.values()]
      .map((company) => {
        const categories = [...company.byCategory.entries()]
          .map(([category, teams]) => ({
            category,
            ...metrics(merge(teams.map((team) => team.aggregate))),
            teams: teams
              .map((team) => {
                const record = teamById.get(team.teamId);
                return {
                  teamId: team.teamId,
                  name: record?.name?.trim() || record?.code?.trim() || 'Unknown team',
                  ...metrics(team.aggregate),
                };
              })
              .sort(byRepaired),
          }))
          .sort((left, right) => CATEGORY_ORDER.indexOf(left.category) - CATEGORY_ORDER.indexOf(right.category));
        return {
          companyId: company.id,
          name: company.name,
          ...metrics(merge([...company.byCategory.values()].flat().map((team) => team.aggregate))),
          categories,
        };
      })
      .sort(byRepaired);

    return {
      period: label,
      from: start.toISOString(),
      to: end.toISOString(),
      totals: {
        repaired: sum('repaired'),
        closed: sum('closed'),
        sentBack: sum('sentBack'),
        cannotRepair: sum('cannotRepair'),
        onHand: sum('onHand'),
      },
      teams: rows,
      tree,
      generatedAt: new Date().toISOString(),
    };
  }

  /** Companies whose maintenance work the viewer may see (null = ADMIN, all). */
  private async maintenancePerformanceOrgIds(user: RequestUser): Promise<string[] | null> {
    if (user.role === UserRole.ADMIN) return null;
    const ctx = await buildScopeContext(this.prisma, user);
    return ctx.maintenanceOrgIds.length
      ? ctx.maintenanceOrgIds
      : user.organizationId
        ? [user.organizationId]
        : [];
  }

  /**
   * Survey output day by day for every crew member in scope (plan §19, N58):
   * one row per UTC+8 day per person — distinct poles and inspections. Same
   * scope and day bucketing as {@link aggregateCrewPerformance}.
   */
  async aggregateCrewPerformanceByDay(user: RequestUser, fromInput?: string, toInput?: string) {
    this.assertCanViewCrewPerformance(user);
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const ctx = await buildScopeContext(this.prisma, user);
    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        completionStatus: InspectionCompletionStatus.SUBMITTED,
        submittedAt: { gte: start, lt: end },
        siteVisit: siteVisitOversightWhere(user, ctx),
      },
      select: { assetId: true, createdByUserId: true, submittedAt: true },
    });

    const byKey = new Map<string, { date: string; userId: string; assets: Set<string>; inspections: number }>();
    for (const row of inspections) {
      if (!row.submittedAt) continue;
      const date = this.crewPerfDateKey(row.submittedAt);
      const key = `${date}|${row.createdByUserId}`;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { date, userId: row.createdByUserId, assets: new Set(), inspections: 0 };
        byKey.set(key, entry);
      }
      entry.assets.add(row.assetId);
      entry.inspections += 1;
    }

    const userIds = [...new Set([...byKey.values()].map((entry) => entry.userId))];
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: {
            id: true,
            name: true,
            email: true,
            team: { select: { name: true, code: true } },
            organization: { select: { id: true, name: true } },
          },
        })
      : [];
    const userById = new Map(users.map((row) => [row.id, row]));

    const rows = [...byKey.values()]
      .map((entry) => {
        const record = userById.get(entry.userId);
        return {
          date: entry.date,
          userId: entry.userId,
          name: record?.name?.trim() || record?.email || 'Unknown user',
          teamName: record?.team?.name?.trim() || record?.team?.code?.trim() || null,
          companyName: record?.organization?.name?.trim() || null,
          companyId: record?.organization?.id ?? null,
          assetsInspected: entry.assets.size,
          submittedInspections: entry.inspections,
        };
      })
      .sort(
        (left, right) =>
          right.date.localeCompare(left.date) ||
          right.assetsInspected - left.assetsInspected ||
          left.name.localeCompare(right.name),
      );
    return { period: label, from: start.toISOString(), to: end.toISOString(), rows };
  }

  /**
   * Maintenance output day by day per team (plan §19, N58): repaired (marked
   * done, cannot-repair apart) and verified on each UTC+8 day. Same scope and
   * team credit as {@link aggregateMaintenancePerformance}.
   */
  async aggregateMaintenancePerformanceByDay(user: RequestUser, fromInput?: string, toInput?: string) {
    this.assertCanViewCrewPerformance(user);
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const period = { gte: start, lt: end };
    const orgIds = await this.maintenancePerformanceOrgIds(user);
    const defects = await this.prisma.defect.findMany({
      where: {
        inspectionItemResult: { inspection: { tenantId: user.tenantId } },
        ...(orgIds === null ? {} : { maintenanceOrganizationId: { in: orgIds } }),
        AND: [
          { OR: [{ assignedToTeamId: { not: null } }, { assignedTeamId: { not: null } }] },
          { OR: [{ maintainedAt: period }, { closureVerifiedAt: period }] },
        ],
      },
      select: {
        assignedToTeamId: true,
        assignedTeamId: true,
        maintainedAt: true,
        closureVerifiedAt: true,
        resolutionOutcome: true,
      },
    });
    const inPeriod = (date: Date | null): date is Date => date !== null && date >= start && date < end;

    const byKey = new Map<string, { date: string; teamId: string; repaired: number; cannotRepair: number; closed: number }>();
    const entry = (date: string, teamId: string) => {
      const key = `${date}|${teamId}`;
      let value = byKey.get(key);
      if (!value) {
        value = { date, teamId, repaired: 0, cannotRepair: 0, closed: 0 };
        byKey.set(key, value);
      }
      return value;
    };
    for (const defect of defects) {
      const teamId = defect.assignedToTeamId ?? defect.assignedTeamId;
      if (!teamId) continue;
      if (inPeriod(defect.maintainedAt)) {
        const day = entry(this.crewPerfDateKey(defect.maintainedAt), teamId);
        if (isCannotRepairOutcome(defect.resolutionOutcome)) day.cannotRepair += 1;
        else day.repaired += 1;
      }
      if (inPeriod(defect.closureVerifiedAt)) {
        entry(this.crewPerfDateKey(defect.closureVerifiedAt), teamId).closed += 1;
      }
    }

    const teamIds = [...new Set([...byKey.values()].map((value) => value.teamId))];
    const teams = teamIds.length
      ? await this.prisma.team.findMany({
          where: { id: { in: teamIds } },
          select: { id: true, name: true, code: true, organization: { select: { id: true, name: true } } },
        })
      : [];
    const teamById = new Map(teams.map((team) => [team.id, team]));
    const rows = [...byKey.values()]
      .map((value) => {
        const team = teamById.get(value.teamId);
        return {
          ...value,
          teamName: team?.name?.trim() || team?.code?.trim() || 'Unknown team',
          companyName: team?.organization?.name?.trim() || null,
          companyId: team?.organization?.id ?? null,
        };
      })
      .sort(
        (left, right) =>
          right.date.localeCompare(left.date) ||
          right.repaired - left.repaired ||
          left.teamName.localeCompare(right.teamName),
      );
    return { period: label, from: start.toISOString(), to: end.toISOString(), rows };
  }

  /**
   * One company's survey progress by scope (plan §19): SAVR / SAVT / … with
   * each team inside — distinct poles, inspections and surveyors in the period.
   * Credit follows the surveyor's company + team, like the leaderboard.
   */
  async aggregateSurveyScopes(
    user: RequestUser,
    organizationId: string,
    fromInput?: string,
    toInput?: string,
  ) {
    this.assertCanViewCrewPerformance(user);
    if (!organizationId) throw new BadRequestException('organizationId is required.');
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const ctx = await buildScopeContext(this.prisma, user);
    // Credit follows the surveyor's company: that company's users first.
    const [company, members] = await Promise.all([
      this.prisma.organization.findFirst({ where: { id: organizationId }, select: { id: true, name: true } }),
      this.prisma.user.findMany({
        where: { tenantId: user.tenantId, organizationId },
        select: { id: true, team: { select: { name: true, code: true } } },
      }),
    ]);
    const teamOfUser = new Map(
      members.map((member) => [
        member.id,
        member.team?.name?.trim() || member.team?.code?.trim() || 'No team',
      ]),
    );
    const inspections = members.length
      ? await this.prisma.inspection.findMany({
          where: {
            tenantId: user.tenantId,
            completionStatus: InspectionCompletionStatus.SUBMITTED,
            submittedAt: { gte: start, lt: end },
            siteVisit: siteVisitOversightWhere(user, ctx),
            createdByUserId: { in: members.map((member) => member.id) },
          },
          select: {
            assetId: true,
            createdByUserId: true,
            operationalScope: true,
            siteVisit: { select: { operationalScope: true } },
          },
        })
      : [];

    type Totals = { assets: Set<string>; inspections: number; surveyors: Set<string> };
    const empty = (): Totals => ({ assets: new Set(), inspections: 0, surveyors: new Set() });
    const byScope = new Map<string, { totals: Totals; teams: Map<string, Totals> }>();
    for (const row of inspections) {
      const scope = row.operationalScope ?? row.siteVisit?.operationalScope ?? 'OTHER';
      const team = teamOfUser.get(row.createdByUserId) ?? 'No team';
      let bucket = byScope.get(scope);
      if (!bucket) {
        bucket = { totals: empty(), teams: new Map() };
        byScope.set(scope, bucket);
      }
      let teamTotals = bucket.teams.get(team);
      if (!teamTotals) {
        teamTotals = empty();
        bucket.teams.set(team, teamTotals);
      }
      for (const totals of [bucket.totals, teamTotals]) {
        totals.assets.add(row.assetId);
        totals.inspections += 1;
        totals.surveyors.add(row.createdByUserId);
      }
    }
    const view = (totals: Totals) => ({
      assetsInspected: totals.assets.size,
      submittedInspections: totals.inspections,
      surveyors: totals.surveyors.size,
    });
    return {
      period: label,
      company,
      scopes: [...byScope.entries()]
        .map(([scope, bucket]) => ({
          scope,
          ...view(bucket.totals),
          teams: [...bucket.teams.entries()]
            .map(([teamName, totals]) => ({ teamName, ...view(totals) }))
            .sort((left, right) => right.assetsInspected - left.assetsInspected),
        }))
        .sort((left, right) => right.assetsInspected - left.assetsInspected),
    };
  }

  /**
   * One company's maintenance progress by work type (plan §19): Rentis /
   * Cat tiang / Selenggaraan with each team inside. Status right now (to do,
   * in progress, waiting verification, closed — "Mark done" alone is NOT
   * closed) plus what was repaired / verified in the period.
   */
  async aggregateMaintenanceScopes(
    user: RequestUser,
    organizationId: string,
    fromInput?: string,
    toInput?: string,
  ) {
    this.assertCanViewCrewPerformance(user);
    if (!organizationId) throw new BadRequestException('organizationId is required.');
    const orgIds = await this.maintenancePerformanceOrgIds(user);
    if (orgIds !== null && !orgIds.includes(organizationId)) {
      throw new ForbiddenException('That company is outside your view.');
    }
    const { start, end, label } = this.resolvePerformancePeriod(fromInput, toInput);
    const [company, defects] = await Promise.all([
      this.prisma.organization.findFirst({ where: { id: organizationId }, select: { id: true, name: true } }),
      this.prisma.defect.findMany({
        where: {
          maintenanceOrganizationId: organizationId,
          inspectionItemResult: { inspection: { tenantId: user.tenantId } },
          OR: [
            { lifecycleStatus: null },
            {
              lifecycleStatus: {
                notIn: [DefectLifecycleStatus.DETECTED, DefectLifecycleStatus.REJECTED],
              },
            },
          ],
        },
        select: {
          maintenanceCategory: true,
          lifecycleStatus: true,
          status: true,
          maintainedAt: true,
          closureVerifiedAt: true,
          resolutionOutcome: true,
          assignedToTeam: { select: { name: true, code: true } },
          assignedTeam: { select: { name: true, code: true } },
        },
      }),
    ]);

    type Totals = {
      total: number;
      todo: number;
      inProgress: number;
      awaiting: number;
      closed: number;
      repaired: number;
      verified: number;
    };
    const empty = (): Totals => ({ total: 0, todo: 0, inProgress: 0, awaiting: 0, closed: 0, repaired: 0, verified: 0 });
    const inPeriod = (date: Date | null) => date !== null && date >= start && date < end;
    const SUBMITTED: DefectLifecycleStatus[] = [
      DefectLifecycleStatus.COMPLETED,
      DefectLifecycleStatus.VERIFICATION_PENDING,
    ];
    const byCategory = new Map<string, { totals: Totals; teams: Map<string, Totals> }>();
    for (const defect of defects) {
      const category = defect.maintenanceCategory ?? 'SELENGGARAAN';
      const team = defect.assignedToTeam ?? defect.assignedTeam;
      const teamName = team?.name?.trim() || team?.code?.trim() || 'No team yet';
      let bucket = byCategory.get(category);
      if (!bucket) {
        bucket = { totals: empty(), teams: new Map() };
        byCategory.set(category, bucket);
      }
      let teamTotals = bucket.teams.get(teamName);
      if (!teamTotals) {
        teamTotals = empty();
        bucket.teams.set(teamName, teamTotals);
      }
      const submitted = defect.lifecycleStatus !== null && SUBMITTED.includes(defect.lifecycleStatus);
      const closed =
        defect.lifecycleStatus === DefectLifecycleStatus.CLOSED ||
        (!submitted && (defect.status === 'RESOLVED' || defect.status === 'CLOSED'));
      for (const totals of [bucket.totals, teamTotals]) {
        totals.total += 1;
        if (closed) totals.closed += 1;
        else if (submitted) totals.awaiting += 1;
        else if (defect.lifecycleStatus === DefectLifecycleStatus.IN_PROGRESS) totals.inProgress += 1;
        else totals.todo += 1;
        if (inPeriod(defect.maintainedAt) && !isCannotRepairOutcome(defect.resolutionOutcome)) totals.repaired += 1;
        if (inPeriod(defect.closureVerifiedAt)) totals.verified += 1;
      }
    }
    const ORDER = ['RENTIS', 'CAT_TIANG', 'SELENGGARAAN'];
    return {
      period: label,
      company,
      scopes: [...byCategory.entries()]
        .map(([scope, bucket]) => ({
          scope,
          ...bucket.totals,
          teams: [...bucket.teams.entries()]
            .map(([teamName, totals]) => ({ teamName, ...totals }))
            .sort((left, right) => right.total - left.total),
        }))
        .sort((left, right) => ORDER.indexOf(left.scope) - ORDER.indexOf(right.scope)),
    };
  }

  async buildMaintenancePerformance(
    user: RequestUser,
    fromInput?: string,
    toInput?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.aggregateMaintenancePerformance(user, fromInput, toInput);

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet('MAINTENANCE PERFORMANCE');
    sheet.addRow([`Maintenance crew performance — ${data.period}`]);
    sheet.addRow([]);
    const header = sheet.addRow([
      'No',
      'Team',
      'Company',
      'Repaired',
      'Closed (verified)',
      'Sent back',
      'Cannot repair',
      'Pass rate %',
      'Avg hours assigned → done',
      'Active days',
      'On hand now',
    ]);
    header.font = { bold: true };

    data.teams.forEach((row, index) => {
      sheet.addRow([
        index + 1,
        row.teamName,
        row.companyName ?? '',
        row.repaired,
        row.closed,
        row.sentBack,
        row.cannotRepair,
        row.passRate ?? '',
        row.avgHoursToDone ?? '',
        row.activeDays,
        row.onHand,
      ]);
    });

    sheet.addRow([]);
    const totalRow = sheet.addRow([
      '',
      'TOTAL',
      '',
      data.totals.repaired,
      data.totals.closed,
      data.totals.sentBack,
      data.totals.cannotRepair,
      '',
      '',
      '',
      data.totals.onHand,
    ]);
    totalRow.font = { bold: true };

    for (let column = 1; column <= 11; column += 1) {
      sheet.getColumn(column).width = column === 2 || column === 3 ? 26 : column === 9 ? 24 : 14;
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const filename = `maintenance-performance-${data.period.replace(/[^\dA-Za-z-]+/g, '_')}.xlsx`;
    return { buffer: Buffer.from(arrayBuffer), filename };
  }

  /** Pencawang (substation) options for the report selector — tenant scoped.
   *  Each carries its MAINHEAD (for the report page's mainhead filter). A
   *  Substation isn't linked to a MAINHEAD directly, so it's derived from the
   *  Pencawang's site visits (linked MAINHEAD record, else free-text), taking
   *  the most recent visit's. */
  async listSubstations(
    user: RequestUser,
    // includeInactive: the Pencawang-list EXPORT wants deactivated rows too (they
    // still hold poles and still count on Progress) — the report-page selector
    // stays active-only.
    options?: { includeInactive?: boolean },
  ) {
    await this.assertCanReport(user);

    const substations = await this.prisma.substation.findMany({
      where: {
        tenantId: user.tenantId,
        ...(options?.includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        code: true,
        refCode: true,
        name: true,
        location: true,
        // Manual office pin — wins over the check-in-derived coordinate below.
        latitude: true,
        longitude: true,
        isActive: true,
        _count: { select: { assets: true } },
      },
    });

    if (substations.length === 0) {
      return [];
    }

    const visits = await this.prisma.siteVisit.findMany({
      where: {
        tenantId: user.tenantId,
        substationId: { in: substations.map((s) => s.id) },
      },
      orderBy: { startedAt: 'desc' },
      select: {
        id: true,
        substationId: true,
        status: true,
        startedAt: true,
        completedAt: true,
        endedAt: true,
        rondaanSelesaiAt: true,
        laporanSelesaiAt: true,
        archivedAt: true,
        mainhead: true,
        mainheadRecord: { select: { name: true } },
        lifecycleStatus: true,
        // SAVT route visits also hang off a Pencawang (their From end) — they
        // must not drive this SAVR list's status/dates/report (see loop below).
        operationalScope: true,
        checkInLatitude: true,
        checkInLongitude: true,
        // Presence only — enough to know the visit carries a compiled report.
        reports: { select: { id: true }, take: 1 },
      },
    });

    const mainheadBySubstation = new Map<string, string>();
    // Every lifecycle status seen for a Pencawang (across cycles) so the report
    // UI can narrow the Pencawang list by survey status.
    const statusesBySubstation = new Map<string, Set<SurveyLifecycleStatus>>();
    // The current survey's unified status + the Pencawang's coordinate (its most
    // recent visit's check-in GPS) — the report table's Status + Lokasi columns.
    const displayStatusBySubstation = new Map<string, DisplayStatus>();
    // The CURRENT survey's start date (most recent visit — same source as the
    // Status column, so the two always describe the same survey).
    const startedAtBySubstation = new Map<string, Date>();
    // ...and that same survey's completion (null = not completed yet).
    const completedAtBySubstation = new Map<string, Date | null>();
    const coordsBySubstation = new Map<
      string,
      { latitude: number; longitude: number }
    >();
    // The most recent visit that actually HAS a compiled visual report — NOT
    // simply the most recent visit. A re-surveyed Pencawang's newest cycle has no
    // report yet while an older completed cycle still holds the only PDF, so
    // keying the download off the latest visit would hide an existing report.
    const reportVisitBySubstation = new Map<string, string>();
    // Check-in GPS from a SAVT route visit — used only when the Pencawang has no
    // SAVR check-in (a route's check-in is not necessarily AT the Pencawang).
    const routeCoordsBySubstation = new Map<
      string,
      { latitude: number; longitude: number }
    >();
    // Same idea for the mainhead name: SAVR visit first, route visit as fallback.
    const routeMainheadBySubstation = new Map<string, string>();
    for (const visit of visits) {
      // The `in` filter above only matches real Pencawang ids — a standalone
      // visit (substationId null) can never appear here.
      const subId = visit.substationId;
      if (!subId) continue;

      // A SAVT route survey is linked to its From Pencawang, so a newer route
      // visit used to win "most recent" and replace the Pencawang's SAVR status
      // (PE JELWEL: SAVR In Review shown as the route's In Progress). SAVT
      // routes have their own list (listSavtRoutes); here they only lend a
      // mainhead name and a fallback coordinate. Null scope = legacy SAVR.
      if (visit.operationalScope === OperationalScope.SAVT) {
        if (
          !routeCoordsBySubstation.has(subId) &&
          visit.checkInLatitude != null &&
          visit.checkInLongitude != null
        ) {
          routeCoordsBySubstation.set(subId, {
            latitude: visit.checkInLatitude,
            longitude: visit.checkInLongitude,
          });
        }
        const routeMainhead = (
          visit.mainheadRecord?.name ??
          visit.mainhead ??
          ''
        ).trim();
        // Visits are newest-first, so a SAVR mainhead seen later must still
        // win: only remember the route's as a fallback.
        if (routeMainhead && !routeMainheadBySubstation.has(subId)) {
          routeMainheadBySubstation.set(subId, routeMainhead);
        }
        continue;
      }

      if (visit.lifecycleStatus) {
        let statuses = statusesBySubstation.get(visit.substationId);
        if (!statuses) {
          statuses = new Set<SurveyLifecycleStatus>();
          statusesBySubstation.set(visit.substationId, statuses);
        }
        statuses.add(visit.lifecycleStatus);
      }

      // First seen per Pencawang = most recent (ordered desc): its current status.
      if (!displayStatusBySubstation.has(visit.substationId)) {
        displayStatusBySubstation.set(
          visit.substationId,
          deriveDisplayStatus(visit.status, visit.lifecycleStatus),
        );
      }

      if (!startedAtBySubstation.has(visit.substationId)) {
        startedAtBySubstation.set(visit.substationId, visit.startedAt);
        completedAtBySubstation.set(visit.substationId, visitCompletedAt(visit));
      }

      // First visit (most recent) that carries a check-in fix = the Pencawang point.
      if (
        !coordsBySubstation.has(visit.substationId) &&
        visit.checkInLatitude != null &&
        visit.checkInLongitude != null
      ) {
        coordsBySubstation.set(visit.substationId, {
          latitude: visit.checkInLatitude,
          longitude: visit.checkInLongitude,
        });
      }

      // First (most recent) visit carrying a report wins.
      if (
        visit.reports.length > 0 &&
        !reportVisitBySubstation.has(visit.substationId)
      ) {
        reportVisitBySubstation.set(visit.substationId, visit.id);
      }

      const name = (visit.mainheadRecord?.name ?? visit.mainhead ?? '').trim();
      if (name && !mainheadBySubstation.has(visit.substationId)) {
        mainheadBySubstation.set(visit.substationId, name);
      }
    }

    return substations.map(({ _count, ...substation }) => {
      const displayStatus = displayStatusBySubstation.get(substation.id) ?? null;
      const coords =
        coordsBySubstation.get(substation.id) ??
        routeCoordsBySubstation.get(substation.id) ??
        null;
      const reportVisitId = reportVisitBySubstation.get(substation.id) ?? null;
      const hasManualLocation =
        substation.latitude != null && substation.longitude != null;
      return {
        ...substation,
        mainhead:
          mainheadBySubstation.get(substation.id) ??
          routeMainheadBySubstation.get(substation.id) ??
          null,
        // Manual office pin first; else the latest check-in GPS.
        latitude: hasManualLocation ? substation.latitude : (coords?.latitude ?? null),
        longitude: hasManualLocation
          ? substation.longitude
          : (coords?.longitude ?? null),
        displayStatus,
        displayStatusLabel: displayStatus
          ? DISPLAY_STATUS_LABEL[displayStatus]
          : null,
        statuses: [...(statusesBySubstation.get(substation.id) ?? [])],
        assetCount: _count.assets,
        // The current (most recent) survey's start date; null = never surveyed.
        surveyStartedAt: startedAtBySubstation.get(substation.id) ?? null,
        // That same survey's completion; null = never surveyed or still open.
        surveyCompletedAt: completedAtBySubstation.get(substation.id) ?? null,
        // Drives the "Visual Report" download button (null => nothing compiled).
        reportVisitId,
        hasReport: reportVisitId != null,
      };
    });
  }

  /**
   * DC master-reference export: a flat list of every accessible Pencawang with its
   * readable Pencawang Code, Nama Pencawang, Functional Location and lat/long.
   * Pencawang Code = the stable `<Mainhead.code><NNNN>` ref code (blank until the
   * Pencawang has a coded Mainhead). Lat/long = the manual office pin when set,
   * else the most recent site-visit check-in GPS (from listSubstations); BLANK
   * when never visited and never pinned = a "not yet surveyed" flag. Assigns any
   * missing ref codes first, then reads. Tenant + access scoped.
   */
  async buildPencawangList(
    user: RequestUser,
    // Explicit checkbox selection from the report page — omitted/empty = every
    // accessible Pencawang (the DC master reference), ids = just those rows.
    substationIds?: string[],
  ): Promise<{ buffer: Buffer; filename: string }> {
    // Assign a stable ref code to any newly-eligible Pencawang first. Best-effort:
    // a hiccup here must NEVER break the download — uncoded rows just come out blank.
    try {
      await this.ensurePencawangRefCodes(user);
    } catch (error) {
      new Logger(ReportsService.name).warn(
        `ensurePencawangRefCodes failed before export: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Deactivated Pencawang stay in the export: they still hold poles, still
    // count on the Progress page, and DC cross-checks the list against their
    // own register — the Status column is how a deactivated row is spotted.
    const allSubstations = await this.listSubstations(user, {
      includeInactive: true,
    });
    const idFilter = new Set(
      (substationIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    const substations = idFilter.size
      ? allSubstations.filter((substation) => idFilter.has(substation.id))
      : allSubstations;

    const savrActivity = await this.collectSavrSiteActivity(
      user,
      substations.map((substation) => substation.id),
    );

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet('PENCAWANG');
    const header = sheet.addRow([
      'No',
      'Pencawang Code',
      'Nama Pencawang',
      'Functional Location',
      'Latitude',
      'Longitude',
      'Number of Poles',
      'Start Date',
      'Complete Date',
      'Days on Site',
      'Team',
      'Status',
    ]);
    header.font = { bold: true };

    substations.forEach((substation, index) => {
      // SAVR field activity only — SAVT routes have their own Route list.
      // Blank quartet = no SAVR pole inspected here yet.
      const activity = savrActivity.get(substation.id);
      sheet.addRow([
        index + 1,
        // Blank until the Pencawang has a Mainhead whose code is set.
        substation.refCode ?? '',
        substation.name ?? '',
        substation.location ?? '',
        // Manual pin or latest check-in GPS (see listSubstations). Blank when
        // never visited AND never pinned — an empty coordinate flags a
        // Pencawang that has not been surveyed. Numeric otherwise.
        substation.latitude ?? '',
        substation.longitude ?? '',
        // Poles registered under this Pencawang (all cycles).
        substation.assetCount,
        // Earliest / latest FIRST inspection of a pole at this Pencawang —
        // amendments and re-inspections never move these (owner rule 2026-09-08).
        formatDate(activity?.startAt ?? null),
        formatDate(activity?.completeAt ?? null),
        // Distinct calendar days (MYT) holding at least one pole's first
        // inspection — actual days the crew surveyed the site, not the
        // start→complete span, and not amendment days.
        activity?.siteDays ?? '',
        activity?.teams.join(', ') ?? '',
        // Deactivated Pencawang still count on the Progress page while they
        // hold poles — this column is what DC reconciles against.
        substation.isActive ? 'Active' : 'Inactive',
      ]);
    });

    const columnWidths = [6, 16, 34, 34, 14, 14, 14, 13, 13, 12, 24, 12];
    columnWidths.forEach((width, index) => {
      sheet.getColumn(index + 1).width = width;
    });

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `pencawang-list-${stamp}.xlsx`;
    return { buffer: Buffer.from(arrayBuffer), filename };
  }

  /**
   * Per-Pencawang SAVR field-activity aggregates for the Pencawang list export.
   * Every pole counts ONCE, at its FIRST inspection (owner rule 2026-09-08: the
   * client wants actual days on site — amendments and DC-rejection re-inspections
   * must not stretch the span or add days). Start/Complete = the earliest/latest
   * pole's FIRST inspection at the Pencawang; Days on site = distinct MYT
   * calendar days holding at least one pole's first inspection; Teams = every
   * team that first-inspected a pole there, in order of first appearance.
   *
   * "First inspection" is the inspection row's createdAt, minimised per pole
   * across cycles. createdAt is the only surviving trace of the original field
   * date: a resubmit after a send-back reuses the SAME row and overwrites
   * submittedAt with the amendment time, so submittedAt-based dates drift
   * forward (the pre-2026-09-08 behaviour this replaces).
   *
   * SAVR only by design — SAVT routes span Pencawang pairs and are covered by
   * the Route list export instead.
   */
  private async collectSavrSiteActivity(
    user: RequestUser,
    substationIds: string[],
  ): Promise<
    Map<
      string,
      { startAt: Date; completeAt: Date; siteDays: number; teams: string[] }
    >
  > {
    const activity = new Map<
      string,
      { startAt: Date; completeAt: Date; siteDays: number; teams: string[] }
    >();
    if (substationIds.length === 0) {
      return activity;
    }

    // The no-selection export covers every Pencawang in the tenant — chunk the
    // id filter so the IN clause stays bounded. A pole's inspections all live in
    // its own Pencawang's chunk, so chunking never splits a pole's history.
    const CHUNK_SIZE = 200;
    // substationId -> assetId -> that pole's first inspection (+ its team).
    const poleFirst = new Map<
      string,
      Map<string, { at: Date; team: string | null }>
    >();

    for (let i = 0; i < substationIds.length; i += CHUNK_SIZE) {
      const inspections = await this.prisma.inspection.findMany({
        where: {
          tenantId: user.tenantId,
          asset: { substationId: { in: substationIds.slice(i, i + CHUNK_SIZE) } },
          ...EXPORTABLE_INSPECTION_WHERE,
        },
        select: {
          assetId: true,
          operationalScope: true,
          submittedAt: true,
          createdAt: true,
          asset: {
            select: {
              substationId: true,
              assetType: { select: { operationalScope: true, code: true } },
            },
          },
          siteVisit: { select: { team: { select: { name: true } } } },
        },
      });

      for (const inspection of inspections) {
        const substationId = inspection.asset.substationId;
        if (!substationId) {
          continue;
        }
        const scope =
          inspection.operationalScope ??
          inspection.asset.assetType?.operationalScope ??
          inferOperationalScopeFromAssetTypeCode(
            inspection.asset.assetType?.code,
          ) ??
          DEFAULT_OPERATIONAL_SCOPE;
        if (scope !== OperationalScope.SAVR) {
          continue;
        }

        const at = firstInspectionDate(inspection);
        const teamName = inspection.siteVisit?.team?.name?.trim() ?? null;

        let poles = poleFirst.get(substationId);
        if (!poles) {
          poles = new Map();
          poleFirst.set(substationId, poles);
        }
        // A re-surveyed pole has one row per cycle — keep the earliest.
        const existing = poles.get(inspection.assetId);
        if (!existing || at < existing.at) {
          poles.set(inspection.assetId, { at, team: teamName });
        }
      }
    }

    for (const [substationId, poles] of poleFirst) {
      let startAt: Date | null = null;
      let completeAt: Date | null = null;
      const days = new Set<string>();
      // team name -> earliest first-inspection time, for first-appearance order.
      const teams = new Map<string, number>();
      for (const { at, team } of poles.values()) {
        if (!startAt || at < startAt) {
          startAt = at;
        }
        if (!completeAt || at > completeAt) {
          completeAt = at;
        }
        days.add(formatDate(at));
        if (team) {
          const earliest = teams.get(team);
          if (earliest === undefined || at.getTime() < earliest) {
            teams.set(team, at.getTime());
          }
        }
      }
      if (!startAt || !completeAt) {
        continue;
      }
      activity.set(substationId, {
        startAt,
        completeAt,
        siteDays: days.size,
        teams: [...teams.entries()].sort((a, b) => a[1] - b[1]).map(([name]) => name),
      });
    }
    return activity;
  }

  /**
   * Assign a stable ref code `<Mainhead.code><NNNN>` (e.g. KTN0001) to every
   * accessible Pencawang that has a Mainhead-with-a-code but no code yet.
   * Properties (why it's a dependable identifier for DC):
   *  - IMMUTABLE: a code is assigned once and never changes; other Pencawang are
   *    never renumbered and mid-sequence gaps (from a delete) are never back-filled.
   *    The next number = max(existing seq)+1, so the ONE reuse case is hard-deleting
   *    the HIGHEST-numbered Pencawang for a prefix and then adding a new one (rare —
   *    deletes are mostly dummy cleanup; a per-prefix counter table would close it
   *    if absolute never-reuse is ever needed).
   *  - BLANK when the Pencawang has no Mainhead, or its Mainhead has no code.
   *  - IDEMPOTENT: only touches Pencawang missing a code, so it's safe to run before
   *    every export (new Pencawang get coded automatically).
   * Numbering is PER-TENANT and keyed on the prefix STRING (not the Mainhead id), so
   * codes stay unique even if two Mainheads share a code. Max 9999 per prefix.
   */
  async ensurePencawangRefCodes(user: RequestUser): Promise<{ assigned: number }> {
    await this.assertCanReport(user);

    // Newly-eligible: a Mainhead with a code, and no ref code yet. Oldest first so
    // the lower numbers are stable across runs.
    const eligible = await this.prisma.substation.findMany({
      where: {
        tenantId: user.tenantId,
        refCode: null,
        mainhead: { is: { code: { not: null } } },
      },
      select: { id: true, mainhead: { select: { code: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    if (eligible.length === 0) {
      return { assigned: 0 };
    }

    // Highest existing sequence per prefix across ALL tenant ref codes, so new
    // numbers never collide (even across two Mainheads that share a code).
    const existing = await this.prisma.substation.findMany({
      where: { tenantId: user.tenantId, refCode: { not: null } },
      select: { refCode: true },
    });
    const maxByPrefix = new Map<string, number>();
    for (const row of existing) {
      const parsed = parsePencawangRefCode(row.refCode);
      if (!parsed) {
        continue;
      }
      maxByPrefix.set(
        parsed.prefix,
        Math.max(maxByPrefix.get(parsed.prefix) ?? 0, parsed.seq),
      );
    }

    let assigned = 0;
    for (const sub of eligible) {
      const prefix = (sub.mainhead?.code ?? '').trim().toUpperCase();
      if (!prefix) {
        continue; // Mainhead code blank -> leave this Pencawang uncoded.
      }

      const next = (maxByPrefix.get(prefix) ?? 0) + 1;
      if (next > MAX_PENCAWANG_REFCODE_SEQ) {
        continue; // 9999 exhausted for this prefix -> leave blank (extremely unlikely).
      }

      const refCode = `${prefix}${String(next).padStart(4, '0')}`;
      try {
        await this.prisma.substation.update({
          where: { id: sub.id },
          data: { refCode },
        });
        maxByPrefix.set(prefix, next);
        assigned += 1;
      } catch (error) {
        // A concurrent export grabbed this number — advance past it and let the
        // next run code this Pencawang. Only swallow the unique-collision.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          maxByPrefix.set(prefix, next);
          continue;
        }
        throw error;
      }
    }

    return { assigned };
  }

  /**
   * Builds the per-Pencawang SAVR **masterlist** (wide format: metadata columns
   * + one column per checklist item, 1 pole = 1 row) — the inverse of the F2
   * AppSheet importer, so the file round-trips back through it. Read-only,
   * tenant scoped, SAVR assets only, optionally filtered by the survey
   * lifecycle status of the asset's visit.
   */
  async buildPencawangMasterlist(
    user: RequestUser,
    substationId: string,
    lifecycleStatus?: SurveyLifecycleStatus,
  ): Promise<{ buffer: Buffer; filename: string }> {
    await this.assertCanReport(user);

    const substation = await this.prisma.substation.findFirst({
      where: { id: substationId, tenantId: user.tenantId },
      select: { id: true, code: true, name: true },
    });
    if (!substation) {
      throw new NotFoundException('Pencawang (substation) not found.');
    }

    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        asset: { substationId },
        ...EXPORTABLE_INSPECTION_WHERE,
        ...(lifecycleStatus ? { siteVisit: { lifecycleStatus } } : {}),
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        assetId: true,
        templateId: true,
        externalRef: true,
        operationalScope: true,
        submittedAt: true,
        createdAt: true,
        createdBy: { select: { email: true } },
        siteVisit: {
          select: {
            pencawangName: true,
            pencawangCode: true,
            functionalLocation: true,
            mainhead: true,
            mainheadRecord: { select: { name: true } },
            team: { select: { name: true, code: true } },
          },
        },
        asset: {
          select: {
            assetCode: true,
            noTiangLama: true,
            latitude: true,
            longitude: true,
            assetType: { select: { operationalScope: true, code: true } },
          },
        },
        itemResults: {
          where: SURVEY_ITEM_RESULT_WHERE,
          select: { checklistItemId: true, label: true, isDefect: true },
        },
        results: {
          select: {
            templateItemId: true,
            valueText: true,
            valueNumber: true,
            valueBoolean: true,
            valueJson: true,
            valueDate: true,
            valueDateTime: true,
          },
        },
      },
    });

    // SAVR only — resolve scope the same way the rest of the system does
    // (inspection → asset type's scope → inferred from the type code), since an
    // asset type may not have operationalScope set explicitly.
    const savrInspections = inspections.filter(
      (insp) =>
        (insp.operationalScope ??
          insp.asset.assetType?.operationalScope ??
          inferOperationalScopeFromAssetTypeCode(
            insp.asset.assetType?.code,
          )) === OperationalScope.SAVR,
    );

    // One row per asset = its latest matching inspection (list is newest-first).
    const latestByAsset = new Map<string, (typeof savrInspections)[number]>();
    for (const insp of savrInspections) {
      if (!latestByAsset.has(insp.assetId)) {
        latestByAsset.set(insp.assetId, insp);
      }
    }
    const chosen = [...latestByAsset.values()];

    // Map template-item id/label → key across every referenced template version.
    const templateIds = [...new Set(chosen.map((i) => i.templateId))];
    const templateItems = templateIds.length
      ? await this.prisma.inspectionTemplateItem.findMany({
          where: { templateId: { in: templateIds } },
          select: { id: true, key: true, label: true },
        })
      : [];
    const keyById = new Map(templateItems.map((i) => [i.id, i.key]));
    const keyByLabel = new Map(
      templateItems.map((i) => [normLabel(i.label), i.key]),
    );
    const idsByLabel = new Map<string, string[]>();
    for (const item of templateItems) {
      const n = normLabel(item.label);
      const list = idsByLabel.get(n) ?? [];
      list.push(item.id);
      idsByLabel.set(n, list);
    }

    const rows: MasterlistRow[] = chosen
      .map((insp): MasterlistRow => {
        // Which template items still carry a live value vs. were CLEARED (row
        // exists, every column blank). A cleared value withdraws the item's
        // verdict — same rule as overlayItemResult — so its defect mark must
        // not export while the system shows nothing.
        const valuedIds = new Set<string>();
        const clearedIds = new Set<string>();
        for (const r of insp.results) {
          (hasRecordedValue(r) ? valuedIds : clearedIds).add(r.templateItemId);
        }

        const defectKeys = new Set<string>();
        for (const ir of insp.itemResults) {
          if (!ir.isDefect) {
            continue;
          }
          const candidateIds = ir.checklistItemId
            ? [ir.checklistItemId]
            : idsByLabel.get(normLabel(ir.label)) ?? [];
          const withdrawn =
            candidateIds.some((id) => clearedIds.has(id)) &&
            !candidateIds.some((id) => valuedIds.has(id));
          if (withdrawn) {
            continue;
          }
          const key =
            (ir.checklistItemId
              ? keyById.get(ir.checklistItemId)
              : undefined) ?? keyByLabel.get(normLabel(ir.label));
          if (key) {
            defectKeys.add(key);
          }
        }

        const valuesByKey = new Map<string, MasterlistRawValue>();
        for (const r of insp.results) {
          const key = keyById.get(r.templateItemId);
          if (!key) {
            continue;
          }
          valuesByKey.set(key, {
            text: r.valueText ?? null,
            number: r.valueNumber != null ? r.valueNumber.toNumber() : null,
            bool: r.valueBoolean ?? null,
            json: r.valueJson ?? null,
          });
        }

        const lat = insp.asset.latitude;
        const lng = insp.asset.longitude;
        return {
          uniqueId: reverseExternalRef(insp.externalRef),
          userEmail: insp.createdBy?.email ?? '',
          // Live entity names first (what every screen shows); the visit's
          // free-text snapshot — frozen at visit creation and copied forward on
          // re-survey — is only a fallback, so a renamed Pencawang/Mainhead or
          // a moved pole exports the same name the system displays.
          mainhead:
            insp.siteVisit?.mainheadRecord?.name ??
            insp.siteVisit?.mainhead ??
            '',
          team: insp.siteVisit?.team?.name ?? insp.siteVisit?.team?.code ?? '',
          functionalLocation: insp.siteVisit?.functionalLocation ?? '',
          location: lat != null && lng != null ? `${lat}, ${lng}` : '',
          pencawangName: substation.name || insp.siteVisit?.pencawangName || '',
          pencawangCode: substation.code || insp.siteVisit?.pencawangCode || '',
          assetCode: insp.asset.assetCode,
          noTiangLama: insp.asset.noTiangLama ?? '',
          date: firstInspectionDate(insp),
          dateTime: firstInspectionDate(insp),
          defectKeys,
          valuesByKey,
        };
      })
      .sort((a, b) => a.assetCode.localeCompare(b.assetCode));

    const buffer = await buildMasterlistWorkbook(rows);
    const filename = buildMasterlistFilename(substation.name || substation.code);
    return { buffer, filename };
  }

  /**
   * Per-Pencawang "Download Checklist" export (1 pole = 1 row). Scoped by survey
   * type (`scope`, default SAVR):
   *  - SAVR uses the owner's fixed column arrangement ("SUSUNAN UNTUK ML
   *    DOWNLOAD"; the KUANTAN mainhead has its own list) — the fixed block below.
   *  - SAVT (and any other scope) follows the LIVE checklist template: one column
   *    per template item, in the template's own order, so editing the checklist
   *    template changes the report.
   * Read-only, tenant scoped, optionally filtered by the survey lifecycle status
   * of the asset's visit.
   */
  async buildPencawangTemplateMasterlist(
    user: RequestUser,
    substationId: string,
    lifecycleStatus?: SurveyLifecycleStatus,
    scope: OperationalScope = OperationalScope.SAVR,
  ): Promise<{ buffer: Buffer; filename: string }> {
    await this.assertCanReport(user);

    const substation = await this.prisma.substation.findFirst({
      where: { id: substationId, tenantId: user.tenantId },
      select: { id: true, code: true, name: true },
    });
    if (!substation) {
      throw new NotFoundException('Pencawang (substation) not found.');
    }

    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        asset: { substationId },
        ...EXPORTABLE_INSPECTION_WHERE,
        ...(lifecycleStatus ? { siteVisit: { lifecycleStatus } } : {}),
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        assetId: true,
        templateId: true,
        operationalScope: true,
        submittedAt: true,
        lastAmendedAt: true,
        lastAmendedBy: { select: { name: true } },
        createdAt: true,
        createdBy: { select: { name: true, email: true } },
        template: { select: { name: true, version: true } },
        siteVisit: {
          select: {
            pencawangName: true,
            pencawangCode: true,
            mainhead: true,
            mainheadRecord: { select: { name: true } },
            team: { select: { name: true, code: true } },
          },
        },
        asset: {
          select: {
            assetCode: true,
            name: true,
            noTiangLama: true,
            latitude: true,
            longitude: true,
            assetType: { select: { code: true, name: true, operationalScope: true } },
          },
        },
        itemResults: {
          where: SURVEY_ITEM_RESULT_WHERE,
          select: {
            checklistItemId: true,
            label: true,
            result: true,
            isDefect: true,
          },
        },
        results: {
          select: {
            templateItemId: true,
            valueText: true,
            valueNumber: true,
            valueBoolean: true,
            valueJson: true,
            valueDate: true,
            valueDateTime: true,
          },
        },
      },
    });

    // Filter to the requested survey type (SAVR default). Resolve each
    // inspection's scope the way the rest of the system does, defaulting an
    // unresolved asset to SAVR — so a normal Pencawang's SAVR checklist is
    // unchanged and only assets that clearly resolve to another scope (e.g.
    // SAVT) are split out.
    const scoped = inspections.filter(
      (insp) =>
        (insp.operationalScope ??
          insp.asset.assetType?.operationalScope ??
          inferOperationalScopeFromAssetTypeCode(insp.asset.assetType?.code) ??
          DEFAULT_OPERATIONAL_SCOPE) === scope,
    );

    // One row per asset = its latest inspection (the list is newest-first).
    const latestByAsset = new Map<string, (typeof scoped)[number]>();
    for (const insp of scoped) {
      if (!latestByAsset.has(insp.assetId)) {
        latestByAsset.set(insp.assetId, insp);
      }
    }
    // DATE + INSPECTOR credit the FIRST collection (see the helper).
    const firstByAsset = pickFirstInspectionByAsset(scoped);
    const chosen = [...latestByAsset.values()].sort((a, b) =>
      a.asset.assetCode.localeCompare(b.asset.assetCode),
    );

    // Columns = the actual template items used. Dedup by key (stable across
    // template versions); keep the first label/order seen, and remember every
    // item id that maps to the column so values recorded under any version
    // line up under one header.
    const templateIds = [...new Set(chosen.map((i) => i.templateId))];
    const templateItems = templateIds.length
      ? await this.prisma.inspectionTemplateItem.findMany({
          where: { templateId: { in: templateIds } },
          select: {
            id: true,
            key: true,
            label: true,
            sortOrder: true,
            inputType: true,
          },
          orderBy: { sortOrder: 'asc' },
        })
      : [];

    // The dynamic (non-SAVR) layout derives its columns WITH options via
    // deriveTemplateColumns further below; the fetch above still feeds the
    // fixed SAVR label map (itemsByLabel).

    // --- Owner's fixed SAVR arrangement ("SUSUNAN UNTUK ML DOWNLOAD") ---------
    // Every SAVR mainhead uses the fixed column layout; the MAINHEAD named
    // "KUANTAN" keeps the dynamic, template-driven layout below (unchanged).
    // Item columns are matched to the live template items BY (normalized) LABEL,
    // so a label that differs from the template's will come through blank — the
    // headers in SAVR_FIXED_ITEM_LABELS were taken verbatim from a real export.
    const itemsByLabel = new Map<
      string,
      { inputType: InspectionItemInputType; itemIds: Set<string> }
    >();
    for (const item of templateItems) {
      const norm = normalizeChecklistLabel(item.label);
      const existing = itemsByLabel.get(norm);
      if (existing) {
        existing.itemIds.add(item.id);
      } else {
        itemsByLabel.set(norm, {
          inputType: item.inputType,
          itemIds: new Set([item.id]),
        });
      }
    }

    const isKuantanMainhead =
      normalizeChecklistLabel(resolveExportMainheadName(chosen)) ===
      KUANTAN_MAINHEAD_NAME;

    // Both KUANTAN and every other SAVR mainhead use a FIXED column arrangement
    // ("SUSUNAN UNTUK ML DOWNLOAD"); only the item-label list differs — KUANTAN
    // follows the owner's PE_DC_TESTING sample (KUANTAN_FIXED_ITEM_LABELS), the
    // rest use SAVR_FIXED_ITEM_LABELS. Item columns map to live template items by
    // normalized label, so a renamed item comes through blank. (The dynamic,
    // template-driven block further below is retained as a fallback but is no
    // longer reached for SAVR exports.)
    const fixedItemLabels = isKuantanMainhead
      ? KUANTAN_FIXED_ITEM_LABELS
      : SAVR_FIXED_ITEM_LABELS;
    // A fixed arrangement is defined only for SAVR (the owner's "SUSUNAN UNTUK ML
    // DOWNLOAD"). SAVT — and any other scope — falls through to the dynamic,
    // template-driven block below, which follows the live checklist template.
    if (scope === OperationalScope.SAVR && fixedItemLabels.length > 0) {
      const fixedWorkbook = new Workbook();
      fixedWorkbook.creator = 'ASCURE';
      fixedWorkbook.created = new Date();
      const fixedSheet = fixedWorkbook.addWorksheet('CHECKLIST');
      fixedSheet.addRow([
      ...SAVR_FIXED_META_HEADERS,
      ...fixedItemLabels,
      ...AMENDMENT_HEADERS,
    ]);
      fixedSheet.getRow(1).font = { bold: true };

      for (const insp of chosen) {
        const firstInsp = firstByAsset.get(insp.assetId) ?? insp;
        const resultByItemId = new Map<string, (typeof insp.results)[number]>();
        for (const r of insp.results) {
          resultByItemId.set(r.templateItemId, r);
        }
        const verdictByItemId = new Map<string, InspectionItemResultValue>();
        for (const ir of insp.itemResults) {
          if (ir.checklistItemId) {
            verdictByItemId.set(ir.checklistItemId, ir.result);
          }
        }

        const meta: (string | number)[] = [
          sanitizeText(
            insp.siteVisit?.mainheadRecord?.name ?? insp.siteVisit?.mainhead ?? '',
          ),
          sanitizeText(
            insp.siteVisit?.team?.name ?? insp.siteVisit?.team?.code ?? '',
          ),
          formatDate(firstInspectionDate(firstInsp)),
          sanitizeText(
            firstInsp.createdBy?.name || firstInsp.createdBy?.email || '',
          ),
          insp.asset.latitude != null && insp.asset.longitude != null
            ? `${Number(insp.asset.latitude)}, ${Number(insp.asset.longitude)}`
            : '',
          // Live entity name/code first — matches every screen; the visit's
          // frozen snapshot is only a fallback.
          sanitizeText(substation.code || insp.siteVisit?.pencawangCode || ''),
          sanitizeText(substation.name || insp.siteVisit?.pencawangName || ''),
          sanitizeText(insp.asset.assetCode),
          sanitizeText(insp.asset.noTiangLama || insp.asset.name || ''),
        ];

        const itemCells = fixedItemLabels.map((label) => {
          const col = itemsByLabel.get(normalizeChecklistLabel(label));
          if (!col) {
            return '';
          }
          let result: (typeof insp.results)[number] | undefined;
          let verdict: InspectionItemResultValue | undefined;
          for (const id of col.itemIds) {
            if (!result) result = resultByItemId.get(id);
            if (!verdict) verdict = verdictByItemId.get(id);
          }
          return resolveTemplateCell(col.inputType, result, verdict);
        });

        fixedSheet.addRow([...meta, ...itemCells, ...amendmentCells(insp)]);
      }

      fixedSheet.columns.forEach((column, index) => {
        column.width = index < SAVR_FIXED_META_HEADERS.length ? 18 : 16;
      });

      const fixedArrayBuffer = await fixedWorkbook.xlsx.writeBuffer();
      const fixedBuffer = Buffer.from(fixedArrayBuffer as ArrayBuffer);
      const fixedSafe =
        (substation.name || substation.code || 'PENCAWANG')
          .replace(/[^A-Za-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '') || 'PENCAWANG';
      return { buffer: fixedBuffer, filename: `${fixedSafe}_CHECKLIST.xlsx` };
    }

    const META_HEADERS = [
      'Pencawang Code',
      'Pencawang Name',
      // SAVR identity: asset code = NO TIANG RONDAAN, asset name = NO TIANG LAMA
      // (see AddAssetScreen / the No Tiang Lama meta value below).
      'NO TIANG RONDAAN',
      'NO TIANG LAMA',
      'Asset Type',
      'Template',
      'Inspector',
      'Submitted (MYT)',
      'LOCATION',
    ];

    const columns = await this.deriveTemplateColumns(templateIds);

    const workbook = new Workbook();
    workbook.creator = 'ASCURE';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('CHECKLIST');
    // TNB matrix layout: dropdown items span one sub-column per answer with a
    // "1" under the crew's pick (see writeTemplateMatrixHeader).
    writeTemplateMatrixHeader(sheet, META_HEADERS, columns, AMENDMENT_HEADERS);

    for (const insp of chosen) {
      // Index this inspection's recorded values, defect verdicts and photos by
      // template item id, so each column resolves its cell by field type.
      const firstInsp = firstByAsset.get(insp.assetId) ?? insp;
      const resultByItemId = new Map<string, (typeof insp.results)[number]>();
      for (const r of insp.results) {
        resultByItemId.set(r.templateItemId, r);
      }
      const verdictByItemId = new Map<string, InspectionItemResultValue>();
      for (const ir of insp.itemResults) {
        if (ir.checklistItemId) {
          verdictByItemId.set(ir.checklistItemId, ir.result);
        }
      }
      const meta: (string | number)[] = [
        // Live entity name/code first — matches every screen; the visit's
        // frozen snapshot is only a fallback.
        sanitizeText(substation.code || insp.siteVisit?.pencawangCode || ''),
        sanitizeText(substation.name || insp.siteVisit?.pencawangName || ''),
        sanitizeText(insp.asset.assetCode),
        // NO TIANG LAMA: the SAVR mobile workflow captures the painted label as
        // the asset NAME (Asset Code = NO TIANG RONDAAN); only the F2 import
        // populates asset.noTiangLama. Prefer the dedicated field, fall back to
        // the name so field-created poles aren't blank.
        sanitizeText(insp.asset.noTiangLama || insp.asset.name || ''),
        sanitizeText(insp.asset.assetType?.name ?? insp.asset.assetType?.code ?? ''),
        sanitizeText(
          insp.template ? `${insp.template.name} v${insp.template.version}` : '',
        ),
        sanitizeText(
          firstInsp.createdBy?.name || firstInsp.createdBy?.email || '',
        ),
        formatDateTime(firstInspectionDate(firstInsp)),
        insp.asset.latitude != null && insp.asset.longitude != null
          ? `${Number(insp.asset.latitude)}, ${Number(insp.asset.longitude)}`
          : '',
      ];

      const itemCells = templateMatrixCells(
        columns,
        resultByItemId,
        verdictByItemId,
      );

      sheet.addRow([...meta, ...itemCells, ...amendmentCells(insp)]);
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const safe =
      (substation.name || substation.code || 'PENCAWANG')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'PENCAWANG';
    // SAVR returns from the fixed block above; the dynamic block is reached for
    // SAVT (and any non-SAVR scope), so tag the filename with the scope.
    const scopeTag = scope === OperationalScope.SAVR ? '' : `_${scope}`;
    return { buffer, filename: `${safe}${scopeTag}_CHECKLIST.xlsx` };
  }

  /**
   * Bulk "Download Checklist" for SAVR — every pole across ALL Pencawang in the
   * current filter (a single MAINHEAD, or all of them) merged into ONE sheet,
   * using the same fixed column arrangement as the per-Pencawang export. Rows
   * self-identify via the MAINHEAD / Pencawang Code / Pencawang Name meta columns.
   * Read-only, tenant scoped, optionally filtered by survey lifecycle status.
   */
  async buildBulkPencawangChecklist(
    user: RequestUser,
    mainhead: string | undefined,
    lifecycleStatus?: SurveyLifecycleStatus,
    substationIds?: string[],
  ): Promise<{ buffer: Buffer; filename: string }> {
    await this.assertCanReport(user);

    const mainheadFilter = (mainhead ?? '').trim();
    const allMainheads =
      !mainheadFilter || mainheadFilter.toUpperCase() === 'ALL';
    // Explicit Pencawang selection (checkbox "Download selected") narrows at the DB.
    const idFilter = substationIds?.map((id) => id.trim()).filter(Boolean) ?? [];

    const siteVisitWhere: Prisma.SiteVisitWhereInput = {
      ...(lifecycleStatus ? { lifecycleStatus } : {}),
      ...(idFilter.length ? { substationId: { in: idFilter } } : {}),
    };
    // Tenant-wide pull, narrowed by status/selection at the DB and by scope/mainhead
    // below. PHASE 1 is deliberately light — no checklist answers — just enough
    // to pick each pole's latest + first inspection and sort the rows. Loading
    // every inspection version WITH its answers at once pushed the API past its
    // memory limit (89-Pencawang KUANTAN export, 2026-09-28: the API restarted
    // mid-request on every attempt, dropping crews' requests with it).
    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        ...EXPORTABLE_INSPECTION_WHERE,
        ...(Object.keys(siteVisitWhere).length
          ? { siteVisit: siteVisitWhere }
          : {}),
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        assetId: true,
        templateId: true,
        operationalScope: true,
        submittedAt: true,
        createdAt: true,
        createdBy: { select: { name: true, email: true } },
        siteVisit: {
          select: {
            pencawangName: true,
            mainhead: true,
            mainheadRecord: { select: { name: true } },
          },
        },
        asset: {
          select: {
            assetCode: true,
            assetType: { select: { code: true, operationalScope: true } },
            substation: { select: { name: true } },
          },
        },
      },
    });

    // SAVR only, narrowed to the chosen MAINHEAD (resolved exactly as the report
    // UI does: the linked mainhead record name, else the free-text mainhead).
    const scoped = inspections.filter((insp) => {
      const resolvedScope =
        insp.operationalScope ??
        insp.asset.assetType?.operationalScope ??
        inferOperationalScopeFromAssetTypeCode(insp.asset.assetType?.code) ??
        DEFAULT_OPERATIONAL_SCOPE;
      if (resolvedScope !== OperationalScope.SAVR) {
        return false;
      }
      if (allMainheads) {
        return true;
      }
      const name = (
        insp.siteVisit?.mainheadRecord?.name ??
        insp.siteVisit?.mainhead ??
        ''
      ).trim();
      return name === mainheadFilter;
    });

    // One row per asset = its latest inspection (list is newest-first); grouped by
    // Pencawang then pole code so each Pencawang's poles stay together.
    const latestByAsset = new Map<string, (typeof scoped)[number]>();
    for (const insp of scoped) {
      if (!latestByAsset.has(insp.assetId)) {
        latestByAsset.set(insp.assetId, insp);
      }
    }
    // DATE + INSPECTOR credit the FIRST collection (see the helper).
    const firstByAsset = pickFirstInspectionByAsset(scoped);
    const chosen = [...latestByAsset.values()].sort((a, b) => {
      const pa =
        a.asset.substation?.name ?? a.siteVisit?.pencawangName ?? '';
      const pb =
        b.asset.substation?.name ?? b.siteVisit?.pencawangName ?? '';
      return (
        pa.localeCompare(pb) || a.asset.assetCode.localeCompare(b.asset.assetCode)
      );
    });

    // Map live template items by normalized label (as the per-Pencawang fixed
    // export does) so the fixed columns line up across every Pencawang's template.
    const templateIds = [...new Set(chosen.map((i) => i.templateId))];
    const templateItems = templateIds.length
      ? await this.prisma.inspectionTemplateItem.findMany({
          where: { templateId: { in: templateIds } },
          select: { id: true, label: true, inputType: true },
        })
      : [];
    const itemsByLabel = new Map<
      string,
      { inputType: InspectionItemInputType; itemIds: Set<string> }
    >();
    for (const item of templateItems) {
      const norm = normalizeChecklistLabel(item.label);
      const existing = itemsByLabel.get(norm);
      if (existing) {
        existing.itemIds.add(item.id);
      } else {
        itemsByLabel.set(norm, {
          inputType: item.inputType,
          itemIds: new Set([item.id]),
        });
      }
    }

    // A single MAINHEAD picks its fixed item list (KUANTAN has its own); "all
    // mainheads" falls back to the standard SAVR-KLB layout — KUANTAN-only items
    // simply map blank there.
    const fixedItemLabels =
      !allMainheads &&
      normalizeChecklistLabel(mainheadFilter) === KUANTAN_MAINHEAD_NAME
        ? KUANTAN_FIXED_ITEM_LABELS
        : SAVR_FIXED_ITEM_LABELS;

    // PHASE 2: stream the rows. The answers are fetched per chunk of chosen
    // inspections and each row is committed to a streaming workbook as it is
    // built, so memory stays flat however many Pencawang are selected.
    const headers = [
      ...SAVR_FIXED_META_HEADERS,
      ...fixedItemLabels,
      ...AMENDMENT_HEADERS,
    ];
    const output = new PassThrough();
    const outputChunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => outputChunks.push(chunk));
    const outputDone = new Promise<void>((resolve, reject) => {
      output.on('end', resolve);
      output.on('error', reject);
    });
    const workbook = new stream.xlsx.WorkbookWriter({
      stream: output,
      useStyles: true,
      // Shared strings (as the in-memory writer used) keep blank cells as empty
      // text, not missing — byte-for-byte parity for the QR pipeline readers.
      useSharedStrings: true,
    });
    workbook.creator = 'ASCURE';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('CHECKLIST');
    sheet.columns = headers.map((_, index) => ({
      width: index < SAVR_FIXED_META_HEADERS.length ? 18 : 16,
    }));
    const headerRow = sheet.addRow(headers);
    headerRow.font = { bold: true };
    headerRow.commit();

    for (let offset = 0; offset < chosen.length; offset += BULK_CHECKLIST_CHUNK) {
      const slice = chosen.slice(offset, offset + BULK_CHECKLIST_CHUNK);
      const details = await this.prisma.inspection.findMany({
        where: { id: { in: slice.map((pick) => pick.id) } },
        select: {
          id: true,
          createdAt: true,
          submittedAt: true,
          lastAmendedAt: true,
          lastAmendedBy: { select: { name: true } },
          siteVisit: {
            select: {
              pencawangName: true,
              pencawangCode: true,
              mainhead: true,
              mainheadRecord: { select: { name: true } },
              team: { select: { name: true, code: true } },
            },
          },
          asset: {
            select: {
              assetCode: true,
              name: true,
              noTiangLama: true,
              latitude: true,
              longitude: true,
              // The pole's CURRENT Pencawang — the bulk export's rows must carry
              // the live entity name/code the screens show, not only the visit's
              // frozen snapshot.
              substation: { select: { name: true, code: true } },
            },
          },
          itemResults: { where: SURVEY_ITEM_RESULT_WHERE, select: { checklistItemId: true, result: true } },
          results: {
            select: {
              templateItemId: true,
              valueText: true,
              valueNumber: true,
              valueBoolean: true,
              valueJson: true,
              valueDate: true,
              valueDateTime: true,
            },
          },
        },
      });
      const detailById = new Map(details.map((detail) => [detail.id, detail]));

      for (const pick of slice) {
        const insp = detailById.get(pick.id);
        if (!insp) {
          continue;
        }
        const firstInsp = firstByAsset.get(pick.assetId) ?? pick;
        const resultByItemId = new Map<string, (typeof insp.results)[number]>();
        for (const r of insp.results) {
          resultByItemId.set(r.templateItemId, r);
        }
        const verdictByItemId = new Map<string, InspectionItemResultValue>();
        for (const ir of insp.itemResults) {
          if (ir.checklistItemId) {
            verdictByItemId.set(ir.checklistItemId, ir.result);
          }
        }

        const meta: (string | number)[] = [
          sanitizeText(
            insp.siteVisit?.mainheadRecord?.name ?? insp.siteVisit?.mainhead ?? '',
          ),
          sanitizeText(
            insp.siteVisit?.team?.name ?? insp.siteVisit?.team?.code ?? '',
          ),
          formatDate(firstInspectionDate(firstInsp)),
          sanitizeText(
            firstInsp.createdBy?.name || firstInsp.createdBy?.email || '',
          ),
          insp.asset.latitude != null && insp.asset.longitude != null
            ? `${Number(insp.asset.latitude)}, ${Number(insp.asset.longitude)}`
            : '',
          // The pole's CURRENT Pencawang first (matches the screens); the visit
          // snapshot only fills in if the relation is somehow missing.
          sanitizeText(
            insp.asset.substation?.code ?? insp.siteVisit?.pencawangCode ?? '',
          ),
          sanitizeText(
            insp.asset.substation?.name ?? insp.siteVisit?.pencawangName ?? '',
          ),
          sanitizeText(insp.asset.assetCode),
          sanitizeText(insp.asset.noTiangLama || insp.asset.name || ''),
        ];

        const itemCells = fixedItemLabels.map((label) => {
          const col = itemsByLabel.get(normalizeChecklistLabel(label));
          if (!col) {
            return '';
          }
          let result: (typeof insp.results)[number] | undefined;
          let verdict: InspectionItemResultValue | undefined;
          for (const id of col.itemIds) {
            if (!result) result = resultByItemId.get(id);
            if (!verdict) verdict = verdictByItemId.get(id);
          }
          return resolveTemplateCell(col.inputType, result, verdict);
        });

        sheet
          .addRow([...meta, ...itemCells, ...amendmentCells(insp)])
          .commit();
      }
    }

    sheet.commit();
    await workbook.commit();
    await outputDone;
    const buffer = Buffer.concat(outputChunks);
    const base = allMainheads ? 'ALL_PENCAWANG' : mainheadFilter;
    const safe =
      base.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') ||
      'ALL_PENCAWANG';
    const statusTag = lifecycleStatus ? `_${lifecycleStatus}` : '';
    return { buffer, filename: `${safe}${statusTag}_CHECKLIST.xlsx` };
  }

  /**
   * SAVT routes for the report selector — the distinct routes (KOD TIANG) across
   * the tenant's SAVT site visits, each with its From/To Pencawang and a count of
   * inspected poles. SAVT data is grouped by ROUTE (From → To), not by Pencawang.
   */
  async listSavtRoutes(user: RequestUser) {
    await this.assertCanReport(user);

    const visits = await this.prisma.siteVisit.findMany({
      where: {
        tenantId: user.tenantId,
        operationalScope: OperationalScope.SAVT,
        routeCode: { not: null },
      },
      orderBy: { startedAt: 'desc' },
      select: {
        id: true,
        // Presence only — enough to know the visit carries a compiled report.
        reports: { select: { id: true }, take: 1 },
        routeCode: true,
        substationId: true,
        fromPencawangId: true,
        functionalLocation: true,
        pencawangName: true,
        pencawangCode: true,
        mainhead: true,
        mainheadRecord: { select: { name: true } },
        fromPencawang: { select: { name: true, code: true } },
        toPencawang: { select: { name: true, code: true } },
        status: true,
        lifecycleStatus: true,
        startedAt: true,
        completedAt: true,
        endedAt: true,
        rondaanSelesaiAt: true,
        laporanSelesaiAt: true,
        archivedAt: true,
        checkInLatitude: true,
        checkInLongitude: true,
      },
    });

    // Inspected-pole counts per route (distinct assets whose inspection's visit
    // carries the route) — a route can be re-surveyed across cycles. A route is
    // keyed by its From Pencawang + KOD TIANG: the code alone is NOT unique.
    const poleRows = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        siteVisit: { operationalScope: OperationalScope.SAVT, routeCode: { not: null } },
      },
      select: {
        assetId: true,
        siteVisit: {
          select: { routeCode: true, fromPencawangId: true, substationId: true },
        },
      },
    });
    const polesByRoute = new Map<string, Set<string>>();
    for (const row of poleRows) {
      const code = (row.siteVisit?.routeCode ?? '').trim();
      if (!code || !row.siteVisit) {
        continue;
      }
      const key = savtRouteKey(savtFeederOwnerOf(row.siteVisit), code);
      let set = polesByRoute.get(key);
      if (!set) {
        set = new Set<string>();
        polesByRoute.set(key, set);
      }
      set.add(row.assetId);
    }

    // Span totals per route (GPS distance pole → its parent on the route).
    const spansByFeeder = await loadSavtFeederSpans(this.prisma, user.tenantId);
    const spansByLookup = new Map(
      [...spansByFeeder.values()].map((route) => [
        `${route.substationId}|${route.code}`,
        route,
      ]),
    );

    // First visit seen per route = the most recent (ordered desc) → its From/To.
    const byRoute = new Map<
      string,
      {
        /** "<From Pencawang id>:<KOD TIANG>" — the selection/download key. */
        routeKey: string;
        routeCode: string;
        fromName: string;
        fromCode: string;
        fromFunctionalLocation: string;
        toName: string;
        toCode: string;
        /** From the route's most recent visit — the report page's Mainhead filter. */
        mainhead: string | null;
        poleCount: number;
        /** GPS span totals for the route; null when it has no poles yet. */
        spanSummary: SavtSpanSummary | null;
      }
    >();
    // Every lifecycle status seen on a route (across cycles) for the status filter.
    const statusesByRoute = new Map<string, Set<SurveyLifecycleStatus>>();
    const displayStatusByRoute = new Map<string, DisplayStatus>();
    const startedAtByRoute = new Map<string, Date>();
    const completedAtByRoute = new Map<string, Date | null>();
    // Newest visit on the route that actually HAS a compiled visual report.
    const reportVisitByRoute = new Map<string, string>();
    const coordsByRoute = new Map<
      string,
      { latitude: number; longitude: number }
    >();
    for (const visit of visits) {
      const code = (visit.routeCode ?? '').trim();
      if (!code) {
        continue;
      }
      const owner = savtFeederOwnerOf(visit);
      const key = savtRouteKey(owner, code);

      if (visit.lifecycleStatus) {
        let statuses = statusesByRoute.get(key);
        if (!statuses) {
          statuses = new Set<SurveyLifecycleStatus>();
          statusesByRoute.set(key, statuses);
        }
        statuses.add(visit.lifecycleStatus);
      }

      // First seen per route = most recent: its current status + check-in point.
      if (!displayStatusByRoute.has(key)) {
        displayStatusByRoute.set(
          key,
          deriveDisplayStatus(visit.status, visit.lifecycleStatus),
        );
      }
      // The CURRENT survey's start date (most recent visit — same source as the
      // Status, so the two always describe the same cycle).
      if (!startedAtByRoute.has(key)) {
        startedAtByRoute.set(key, visit.startedAt);
        completedAtByRoute.set(key, visitCompletedAt(visit));
      }
      if (
        !coordsByRoute.has(key) &&
        visit.checkInLatitude != null &&
        visit.checkInLongitude != null
      ) {
        coordsByRoute.set(key, {
          latitude: visit.checkInLatitude,
          longitude: visit.checkInLongitude,
        });
      }

      // Must run BEFORE the byRoute guard: that guard short-circuits every visit
      // after the newest one, but the newest is often the cycle WITHOUT a report
      // (a re-survey in progress) while an older cycle holds the compiled PDF.
      if (visit.reports.length > 0 && !reportVisitByRoute.has(key)) {
        reportVisitByRoute.set(key, visit.id);
      }

      if (byRoute.has(key)) {
        continue;
      }
      const lookup = owner ? savtFeederLookupKey(owner, code) : null;
      byRoute.set(key, {
        routeKey: key,
        routeCode: code,
        fromName: visit.fromPencawang?.name ?? visit.pencawangName ?? '',
        fromCode: visit.fromPencawang?.code ?? visit.pencawangCode ?? '',
        fromFunctionalLocation: visit.functionalLocation ?? '',
        toName: visit.toPencawang?.name ?? '',
        toCode: visit.toPencawang?.code ?? '',
        mainhead:
          visit.mainheadRecord?.name?.trim() || visit.mainhead?.trim() || null,
        poleCount: polesByRoute.get(key)?.size ?? 0,
        spanSummary: (lookup && spansByLookup.get(lookup)?.summary) || null,
      });
    }

    return [...byRoute.values()]
      .map((route) => {
        const displayStatus = displayStatusByRoute.get(route.routeKey) ?? null;
        const coords = coordsByRoute.get(route.routeKey) ?? null;
        const reportVisitId = reportVisitByRoute.get(route.routeKey) ?? null;
        return {
          ...route,
          latitude: coords?.latitude ?? null,
          longitude: coords?.longitude ?? null,
          displayStatus,
          displayStatusLabel: displayStatus
            ? DISPLAY_STATUS_LABEL[displayStatus]
            : null,
          statuses: [...(statusesByRoute.get(route.routeKey) ?? [])],
          // The current (most recent) survey's start date; null = never started.
          surveyStartedAt: startedAtByRoute.get(route.routeKey) ?? null,
          // That same survey's completion; null = still open.
          surveyCompletedAt: completedAtByRoute.get(route.routeKey) ?? null,
          // Drives the "Visual Report" download button (null => nothing compiled).
          reportVisitId,
          hasReport: reportVisitId != null,
        };
      })
      .sort(
        (a, b) =>
          a.routeCode.localeCompare(b.routeCode) ||
          a.fromName.localeCompare(b.fromName),
      );
  }

  /**
   * DC master-reference export for SAVT: a flat list of every accessible route
   * (KOD TIANG) with its From/To Pencawang, Mainhead, check-in lat/long, the
   * NUMBER OF POLES incorporated in the route, the current survey's start date
   * and its unified Status. The route analogue of buildPencawangList — built for
   * the owner's "how many poles does each route carry" reconcile. Pole count =
   * DISTINCT poles inspected on the route across all cycles (a pole shared by
   * two routes counts in each; a pole linked but never inspected does not).
   * `routeKeys` (the report page's checkbox selection: "<From Pencawang id>:<KOD
   * TIANG>", or a bare KOD TIANG from older links) narrows the file;
   * omitted/empty = every route. Span columns: GPS distance pole → its parent
   * on the route (common/savt-spans.ts) — measured length excludes GAP spans.
   */
  async buildSavtRouteList(
    user: RequestUser,
    routeKeys?: string[],
  ): Promise<{ buffer: Buffer; filename: string }> {
    const allRoutes = await this.listSavtRoutes(user);
    const keyFilter = (routeKeys ?? []).map((key) => key.trim()).filter(Boolean);
    const routes = keyFilter.length
      ? allRoutes.filter((route) => matchesSavtRouteKeys(keyFilter, route))
      : allRoutes;

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet('SAVT ROUTES');
    const header = sheet.addRow([
      'No',
      'Route (KOD TIANG)',
      'From Pencawang',
      'To Pencawang',
      'Mainhead',
      'Latitude',
      'Longitude',
      'Number of Poles',
      'Start Survey Date',
      'Status',
      'JUMLAH PANJANG (m)',
      'BIL SPAN',
      'SPAN TERPANJANG (m)',
      'SPAN DITANDA',
      'JURANG No. Tiang (m)',
    ]);
    header.font = { bold: true };

    routes.forEach((route, index) => {
      const spans = route.spanSummary;
      sheet.addRow([
        index + 1,
        route.routeCode,
        route.fromName || route.fromCode || '',
        route.toName || route.toCode || '',
        route.mainhead ?? '',
        // The route's most recent check-in GPS; blank = never checked in.
        route.latitude ?? '',
        route.longitude ?? '',
        route.poleCount,
        formatDate(route.surveyStartedAt),
        route.displayStatusLabel ?? '',
        // Blank = the route has no poles on record yet.
        spans ? spans.measuredLength : '',
        spans ? spans.spanCount : '',
        spans?.longest
          ? `${spans.longest.metres} (${spans.longest.fromNoTiang}→${spans.longest.toNoTiang})`
          : '',
        spans ? spans.flaggedCount : '',
        spans && spans.gapCount > 0 ? spans.gapLength : '',
      ]);
    });

    const columnWidths = [6, 20, 30, 30, 20, 14, 14, 14, 16, 18, 18, 10, 20, 13, 18];
    columnWidths.forEach((width, index) => {
      sheet.getColumn(index + 1).width = width;
    });

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `savt-route-list-${stamp}.xlsx`;
    return { buffer: Buffer.from(arrayBuffer), filename };
  }

  /**
   * Per-ROUTE "Download Checklist" export for SAVT (1 pole = 1 row): every pole on
   * one KOD TIANG route, with the route-flavoured meta columns (TEAM, DATE, From/To
   * Pencawang + functional location, KOD TIANG, LOCATION, No. Tiang, NO TIANG LAMA)
   * then one column per live SAVT checklist template item. The SAVT analogue of
   * buildPencawangTemplateMasterlist (per-Pencawang / SAVR). Read-only, tenant
   * scoped, optionally filtered by survey lifecycle status.
   */
  async buildSavtRouteChecklist(
    user: RequestUser,
    routeKey: string,
    lifecycleStatus?: SurveyLifecycleStatus,
  ): Promise<{ buffer: Buffer; filename: string }> {
    await this.assertCanReport(user);

    // "<From Pencawang id>:<KOD TIANG>" — the code alone is not unique (two
    // lines can share one), so the owner narrows it; a bare code still works.
    const { ownerSubstationId, routeCode: code } = parseSavtRouteKey(routeKey);
    if (!code) {
      throw new NotFoundException('SAVT route not found.');
    }

    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        ...EXPORTABLE_INSPECTION_WHERE,
        siteVisit: {
          operationalScope: OperationalScope.SAVT,
          routeCode: code,
          ...(ownerSubstationId ? savtOwnerVisitWhere(ownerSubstationId) : {}),
          ...(lifecycleStatus ? { lifecycleStatus } : {}),
        },
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        assetId: true,
        templateId: true,
        submittedAt: true,
        lastAmendedAt: true,
        lastAmendedBy: { select: { name: true } },
        createdAt: true,
        createdBy: { select: { name: true, email: true } },
        siteVisit: {
          select: {
            mainhead: true,
            mainheadRecord: { select: { name: true } },
            functionalLocation: true,
            pencawangName: true,
            fromPencawangId: true,
            substationId: true,
            team: { select: { name: true, code: true } },
            fromPencawang: { select: { name: true } },
            toPencawang: { select: { name: true } },
          },
        },
        asset: {
          select: {
            assetCode: true,
            name: true,
            noTiangLama: true,
            latitude: true,
            longitude: true,
          },
        },
        itemResults: { where: SURVEY_ITEM_RESULT_WHERE, select: { checklistItemId: true, result: true } },
        results: {
          select: {
            templateItemId: true,
            valueText: true,
            valueNumber: true,
            valueBoolean: true,
            valueJson: true,
            valueDate: true,
            valueDateTime: true,
          },
        },
      },
    });

    // One row per asset = its latest inspection (newest-first), ordered by No.
    // Tiang along the route (numeric, branches after their trunk).
    const latestByAsset = new Map<string, (typeof inspections)[number]>();
    for (const insp of inspections) {
      if (!latestByAsset.has(insp.assetId)) {
        latestByAsset.set(insp.assetId, insp);
      }
    }
    // DATE + INSPECTOR credit the FIRST collection (see the helper).
    const firstByAsset = pickFirstInspectionByAsset(inspections);
    // Membership-first numbering: a shared pole's assetCode carries only its
    // PRIMARY route's number — this route's number lives in the membership.
    const canonicalRoute = canonicalizeSavtRouteCode(code);
    const membershipIndex = await this.getSavtMembershipIndex(user.tenantId, [
      ...latestByAsset.keys(),
    ]);
    const chosen = [...latestByAsset.values()].sort((a, b) => {
      const ka = noTiangSortKey(
        this.savtNoTiangCell(
          membershipIndex.get(a.assetId),
          canonicalRoute,
          a.asset.assetCode,
          code,
        ),
      );
      const kb = noTiangSortKey(
        this.savtNoTiangCell(
          membershipIndex.get(b.assetId),
          canonicalRoute,
          b.asset.assetCode,
          code,
        ),
      );
      return ka[0] - kb[0] || ka[1].localeCompare(kb[1]);
    });
    const spanOf = await this.savtSpanLookup(
      user.tenantId,
      canonicalRoute ? [canonicalRoute] : [],
    );

    const columns = await this.deriveTemplateColumns([
      ...new Set(chosen.map((i) => i.templateId)),
    ]);

    const workbook = new Workbook();
    workbook.creator = 'ASCURE';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('CHECKLIST');
    // FLAT layout (DC-requested, 2026-08-24): one column per item, the answer
    // text in the cell — the pre-matrix format (see writeTemplateFlatHeader).
    writeTemplateFlatHeader(sheet, SAVT_META_HEADERS, columns, AMENDMENT_HEADERS);

    for (const insp of chosen) {
      const sv = insp.siteVisit;
      const firstInsp = firstByAsset.get(insp.assetId) ?? insp;
      const span = sv ? spanOf(sv, code, insp.assetId) : null;
      const resultByItemId = new Map<string, (typeof insp.results)[number]>();
      for (const r of insp.results) {
        resultByItemId.set(r.templateItemId, r);
      }
      const verdictByItemId = new Map<string, InspectionItemResultValue>();
      for (const ir of insp.itemResults) {
        if (ir.checklistItemId) {
          verdictByItemId.set(ir.checklistItemId, ir.result);
        }
      }

      const meta: (string | number)[] = [
        sanitizeText(sv?.mainheadRecord?.name ?? sv?.mainhead ?? ''),
        sanitizeText(sv?.team?.name ?? sv?.team?.code ?? ''),
        formatDate(firstInspectionDate(firstInsp)),
        sanitizeText(
          firstInsp.createdBy?.name || firstInsp.createdBy?.email || '',
        ),
        sanitizeText(sv?.functionalLocation ?? ''),
        sanitizeText(sv?.fromPencawang?.name ?? sv?.pencawangName ?? ''),
        '', // Functional Location (TO) — not captured at check-in (sample: "can be N/A")
        sanitizeText(sv?.toPencawang?.name ?? ''),
        sanitizeText(code),
        insp.asset.latitude != null && insp.asset.longitude != null
          ? `${Number(insp.asset.latitude)}, ${Number(insp.asset.longitude)}`
          : '',
        sanitizeText(
          this.savtNoTiangCell(
            membershipIndex.get(insp.assetId),
            canonicalRoute,
            insp.asset.assetCode,
            code,
          ),
        ),
        sanitizeText(insp.asset.noTiangLama || insp.asset.name || ''),
        ...savtSpanCells(span),
      ];

      const itemCells = templateFlatCells(
        columns,
        resultByItemId,
        verdictByItemId,
      );

      sheet.addRow([...meta, ...itemCells, ...amendmentCells(insp)]);
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    // Filename uses the From → To Pencawang names (DC's preferred, human-readable
    // form), e.g. "MIUK - KUKUP_SAVT_CHECKLIST.xlsx". Fall back to the KOD TIANG
    // route code if either Pencawang name is missing on the route's visits.
    const routeVisit = chosen.find(
      (i) => i.siteVisit?.fromPencawang?.name && i.siteVisit?.toPencawang?.name,
    );
    const fromName = routeVisit?.siteVisit?.fromPencawang?.name?.trim() ?? '';
    const toName = routeVisit?.siteVisit?.toPencawang?.name?.trim() ?? '';
    const safe =
      fromName && toName
        ? `${fromName} - ${toName}`
            .replace(/[<>:"/\\|?*]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        : code.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') ||
          'SAVT_ROUTE';
    return { buffer, filename: `${safe}_SAVT_CHECKLIST.xlsx` };
  }

  /**
   * Bulk "Download Checklist" for SAVT — every pole across ALL routes merged into
   * ONE sheet (same meta + live-template columns as the per-route export). Rows
   * self-identify via the KOD TIANG / From / To meta columns; columns are the
   * union of every route's checklist template items. Read-only, tenant scoped,
   * optionally filtered by survey lifecycle status.
   */
  async buildBulkSavtChecklist(
    user: RequestUser,
    lifecycleStatus?: SurveyLifecycleStatus,
    routeKeys?: string[],
  ): Promise<{ buffer: Buffer; filename: string }> {
    await this.assertCanReport(user);

    // Explicit route selection (checkbox "Download selected") narrows at the DB.
    // Keys are "<From Pencawang id>:<KOD TIANG>" (a bare code = every route
    // with that code, as before).
    const selected = (routeKeys ?? [])
      .map((key) => key.trim())
      .filter(Boolean)
      .map(parseSavtRouteKey)
      .filter((key) => key.routeCode);
    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        ...EXPORTABLE_INSPECTION_WHERE,
        siteVisit: {
          operationalScope: OperationalScope.SAVT,
          ...(selected.length
            ? {
                OR: selected.map((key) => ({
                  routeCode: key.routeCode,
                  ...(key.ownerSubstationId
                    ? { AND: [savtOwnerVisitWhere(key.ownerSubstationId)] }
                    : {}),
                })),
              }
            : { routeCode: { not: null } }),
          ...(lifecycleStatus ? { lifecycleStatus } : {}),
        },
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        assetId: true,
        templateId: true,
        submittedAt: true,
        lastAmendedAt: true,
        lastAmendedBy: { select: { name: true } },
        createdAt: true,
        createdBy: { select: { name: true, email: true } },
        siteVisit: {
          select: {
            mainhead: true,
            mainheadRecord: { select: { name: true } },
            functionalLocation: true,
            pencawangName: true,
            routeCode: true,
            fromPencawangId: true,
            substationId: true,
            team: { select: { name: true, code: true } },
            fromPencawang: { select: { name: true } },
            toPencawang: { select: { name: true } },
          },
        },
        asset: {
          select: {
            assetCode: true,
            name: true,
            noTiangLama: true,
            latitude: true,
            longitude: true,
          },
        },
        itemResults: { where: SURVEY_ITEM_RESULT_WHERE, select: { checklistItemId: true, result: true } },
        results: {
          select: {
            templateItemId: true,
            valueText: true,
            valueNumber: true,
            valueBoolean: true,
            valueJson: true,
            valueDate: true,
            valueDateTime: true,
          },
        },
      },
    });

    // One row per asset = its latest inspection (newest-first), ordered by route
    // then No. Tiang so each route's poles stay together and in sequence.
    const latestByAsset = new Map<string, (typeof inspections)[number]>();
    for (const insp of inspections) {
      if (!latestByAsset.has(insp.assetId)) {
        latestByAsset.set(insp.assetId, insp);
      }
    }
    // DATE + INSPECTOR credit the FIRST collection (see the helper).
    const firstByAsset = pickFirstInspectionByAsset(inspections);
    // Membership-first numbering per row (see buildSavtRouteChecklist).
    const membershipIndex = await this.getSavtMembershipIndex(user.tenantId, [
      ...latestByAsset.keys(),
    ]);
    const rowNoTiang = (insp: (typeof inspections)[number], route: string) =>
      this.savtNoTiangCell(
        membershipIndex.get(insp.assetId),
        canonicalizeSavtRouteCode(route),
        insp.asset.assetCode,
        route,
      );
    const chosen = [...latestByAsset.values()].sort((a, b) => {
      const ra = (a.siteVisit?.routeCode ?? '').trim();
      const rb = (b.siteVisit?.routeCode ?? '').trim();
      if (ra !== rb) {
        return ra.localeCompare(rb);
      }
      // Two lines can share a KOD TIANG — keep each From Pencawang's together.
      const oa = a.siteVisit ? (savtFeederOwnerOf(a.siteVisit) ?? '') : '';
      const ob = b.siteVisit ? (savtFeederOwnerOf(b.siteVisit) ?? '') : '';
      if (oa !== ob) {
        return oa.localeCompare(ob);
      }
      const ka = noTiangSortKey(rowNoTiang(a, ra));
      const kb = noTiangSortKey(rowNoTiang(b, rb));
      return ka[0] - kb[0] || ka[1].localeCompare(kb[1]);
    });
    const spanOf = await this.savtSpanLookup(user.tenantId, [
      ...new Set(
        chosen
          .map((insp) => canonicalizeSavtRouteCode(insp.siteVisit?.routeCode))
          .filter((code): code is string => !!code),
      ),
    ]);

    const columns = await this.deriveTemplateColumns([
      ...new Set(chosen.map((i) => i.templateId)),
    ]);

    const workbook = new Workbook();
    workbook.creator = 'ASCURE';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('CHECKLIST');
    // FLAT layout (DC-requested, 2026-08-24): one column per item, the answer
    // text in the cell — the pre-matrix format (see writeTemplateFlatHeader).
    writeTemplateFlatHeader(sheet, SAVT_META_HEADERS, columns, AMENDMENT_HEADERS);

    for (const insp of chosen) {
      const sv = insp.siteVisit;
      const code = (sv?.routeCode ?? '').trim();
      const firstInsp = firstByAsset.get(insp.assetId) ?? insp;
      const resultByItemId = new Map<string, (typeof insp.results)[number]>();
      for (const r of insp.results) {
        resultByItemId.set(r.templateItemId, r);
      }
      const verdictByItemId = new Map<string, InspectionItemResultValue>();
      for (const ir of insp.itemResults) {
        if (ir.checklistItemId) {
          verdictByItemId.set(ir.checklistItemId, ir.result);
        }
      }

      const meta: (string | number)[] = [
        sanitizeText(sv?.mainheadRecord?.name ?? sv?.mainhead ?? ''),
        sanitizeText(sv?.team?.name ?? sv?.team?.code ?? ''),
        formatDate(firstInspectionDate(firstInsp)),
        sanitizeText(
          firstInsp.createdBy?.name || firstInsp.createdBy?.email || '',
        ),
        sanitizeText(sv?.functionalLocation ?? ''),
        sanitizeText(sv?.fromPencawang?.name ?? sv?.pencawangName ?? ''),
        '', // Functional Location (TO) — not captured at check-in
        sanitizeText(sv?.toPencawang?.name ?? ''),
        sanitizeText(code),
        insp.asset.latitude != null && insp.asset.longitude != null
          ? `${Number(insp.asset.latitude)}, ${Number(insp.asset.longitude)}`
          : '',
        sanitizeText(rowNoTiang(insp, code)),
        sanitizeText(insp.asset.noTiangLama || insp.asset.name || ''),
        ...savtSpanCells(sv ? spanOf(sv, code, insp.assetId) : null),
      ];

      const itemCells = templateFlatCells(
        columns,
        resultByItemId,
        verdictByItemId,
      );

      sheet.addRow([...meta, ...itemCells, ...amendmentCells(insp)]);
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const statusTag = lifecycleStatus ? `_${lifecycleStatus}` : '';
    return { buffer, filename: `ALL_SAVT_ROUTES${statusTag}_CHECKLIST.xlsx` };
  }

  /**
   * Span lookup for the SAVT checklist exports: the span INTO a pole on the
   * row's route (owner = the visit's From Pencawang, code = KOD TIANG), i.e.
   * from its parent pole to it — the same pole the KELEGAAN reading sits on.
   */
  private async savtSpanLookup(tenantId: string, canonicalCodes: string[]) {
    const feeders = canonicalCodes.length
      ? await loadSavtFeederSpans(this.prisma, tenantId, {
          code: { in: canonicalCodes },
        })
      : new Map();
    const byPole = new Map<string, SavtSpan>();
    for (const feeder of feeders.values()) {
      for (const span of feeder.spans) {
        byPole.set(`${feeder.substationId}|${feeder.code}|${span.toAssetId}`, span);
      }
    }
    return (
      visit: { fromPencawangId: string | null; substationId: string | null },
      routeCode: string,
      assetId: string,
    ): SavtSpan | null => {
      const owner = savtFeederOwnerOf(visit);
      const lookup = owner ? savtFeederLookupKey(owner, routeCode) : null;
      return (lookup && byPole.get(`${lookup}|${assetId}`)) || null;
    };
  }

  /**
   * Per-asset SAVT route memberships (docs/PLAN-savt-shared-poles.md): each
   * pole's canonical route codes with its per-route No. Tiang. Drives the
   * membership-first "No. Tiang" cell (a shared pole's assetCode carries only
   * its primary route's number).
   */
  private async getSavtMembershipIndex(
    tenantId: string,
    assetIds: string[],
  ): Promise<Map<string, { code: string; noTiang: string }[]>> {
    const rows = assetIds.length
      ? await this.prisma.poleFeederMembership.findMany({
          where: {
            assetId: { in: assetIds },
            feeder: { tenantId, kind: FeederKind.SAVT },
          },
          select: {
            assetId: true,
            sequenceIndex: true,
            branchSuffix: true,
            feeder: { select: { code: true } },
          },
        })
      : [];
    const byAsset = new Map<string, { code: string; noTiang: string }[]>();
    for (const row of rows) {
      const list = byAsset.get(row.assetId) ?? [];
      list.push({
        code: row.feeder.code,
        noTiang: `${row.sequenceIndex}${row.branchSuffix}`,
      });
      byAsset.set(row.assetId, list);
    }
    return byAsset;
  }

  /** This route's No. Tiang for a pole: its membership on the route when one
   *  exists (correct for shared poles), else stripped from the assetCode
   *  (pre-backfill fallback). */
  private savtNoTiangCell(
    memberships: { code: string; noTiang: string }[] | undefined,
    canonicalRoute: string | null,
    assetCode: string,
    rawRoute: string,
  ): string {
    const onRoute = canonicalRoute
      ? memberships?.find((m) => m.code === canonicalRoute)
      : undefined;
    return onRoute?.noTiang ?? stripRoutePrefix(assetCode, rawRoute);
  }

  /**
   * Derive the dynamic checklist columns (one per template item, deduped by key
   * across template versions, IMAGE excluded) for the live-template exports.
   */
  private async deriveTemplateColumns(templateIds: string[]) {
    const templateItems = templateIds.length
      ? await this.prisma.inspectionTemplateItem.findMany({
          where: { templateId: { in: templateIds } },
          select: {
            id: true,
            key: true,
            label: true,
            sortOrder: true,
            inputType: true,
            optionsJson: true,
          },
          orderBy: { sortOrder: 'asc' },
        })
      : [];
    const columnsByKey = new Map<string, TemplateExportColumn>();
    for (const item of templateItems) {
      if (item.inputType === InspectionItemInputType.IMAGE) {
        continue; // photos are evidence, not tabular data
      }
      const parsedOptions =
        item.inputType === InspectionItemInputType.SELECT ||
        item.inputType === InspectionItemInputType.MULTI_SELECT
          ? normalizeTemplateSelectOptions(item.optionsJson)
          : null;
      // Merge answers by NORMALIZED LABEL across template versions, collecting
      // every value each answer has ever stored — one sub-column per answer,
      // markable by data recorded under any version.
      const mergeOptions = (
        into: TemplateExportColumn['options'],
      ): TemplateExportColumn['options'] => {
        if (!parsedOptions) {
          return into;
        }
        const merged = into ?? [];
        for (const option of parsedOptions) {
          const found = merged.find(
            (entry) =>
              normalizeChecklistLabel(entry.label) ===
              normalizeChecklistLabel(option.label),
          );
          if (found) {
            if (!found.values.includes(option.value)) {
              found.values.push(option.value);
            }
          } else {
            merged.push({ label: option.label, values: [option.value] });
          }
        }
        return merged;
      };

      const existing = columnsByKey.get(item.key);
      if (existing) {
        existing.itemIds.add(item.id);
        existing.options = mergeOptions(existing.options);
      } else {
        columnsByKey.set(item.key, {
          label: item.label,
          sortOrder: item.sortOrder,
          inputType: item.inputType,
          itemIds: new Set([item.id]),
          options: mergeOptions(null),
        });
      }
    }
    return [...columnsByKey.values()].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label),
    );
  }

  /**
   * Builds the per-Pencawang inspection workbook (Asset Summary, Inspection
   * Results, Defects, Photo URLs). Read-only and tenant scoped. Inspections are
   * anchored to the substation through the inspected asset's substationId.
   * Retained as a detailed alternative; the UI download now uses the masterlist.
   */
  async buildPencawangWorkbook(user: RequestUser, substationId: string) {
    await this.assertCanReport(user);

    const substation = await this.prisma.substation.findFirst({
      where: { id: substationId, tenantId: user.tenantId },
      select: { id: true, code: true, name: true, location: true },
    });

    if (!substation) {
      throw new NotFoundException('Pencawang (substation) not found.');
    }

    const [assets, inspections] = await Promise.all([
      this.prisma.asset.findMany({
        where: { tenantId: user.tenantId, substationId },
        orderBy: [{ assetCode: 'asc' }],
        include: { assetType: { select: { code: true, name: true } } },
      }),
      this.prisma.inspection.findMany({
        where: { tenantId: user.tenantId, asset: { substationId } },
        orderBy: [{ createdAt: 'asc' }],
        include: inspectionInclude,
      }),
    ]);

    const workbook = new Workbook();
    workbook.creator = 'ASCURE';
    workbook.created = new Date();

    this.buildAssetSummarySheet(workbook, substation, assets, inspections);
    this.buildInspectionResultsSheet(workbook, substation, inspections);
    this.buildDefectsSheet(workbook, substation, inspections);
    this.buildPhotosSheet(workbook, substation, inspections);

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const filename = buildFilename(substation.code);

    return { buffer, filename, substation };
  }

  private buildAssetSummarySheet(
    workbook: Workbook,
    substation: SubstationSummary,
    assets: AssetRecord[],
    inspections: InspectionRecord[],
  ): void {
    const sheet = workbook.addWorksheet('Asset Summary');
    sheet.columns = [
      { header: 'Pencawang Code', key: 'pencawangCode', width: 18 },
      { header: 'Pencawang Name', key: 'pencawangName', width: 26 },
      { header: 'Asset Code', key: 'assetCode', width: 20 },
      { header: 'Asset Name', key: 'assetName', width: 24 },
      { header: 'Asset Type', key: 'assetType', width: 22 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Latitude', key: 'latitude', width: 14 },
      { header: 'Longitude', key: 'longitude', width: 14 },
      { header: 'Inspections', key: 'inspectionCount', width: 13 },
      { header: 'Defects', key: 'defectCount', width: 11 },
      { header: 'Open Defects', key: 'openDefectCount', width: 14 },
      { header: 'Created (MYT)', key: 'createdAt', width: 18 },
    ];

    const inspectionCountByAsset = new Map<string, number>();
    const defectCountByAsset = new Map<string, number>();
    const openDefectCountByAsset = new Map<string, number>();

    for (const inspection of inspections) {
      const assetId = inspection.asset.id;
      inspectionCountByAsset.set(
        assetId,
        (inspectionCountByAsset.get(assetId) ?? 0) + 1,
      );

      for (const itemResult of inspection.itemResults) {
        if (!itemResult.defect) {
          continue;
        }

        defectCountByAsset.set(
          assetId,
          (defectCountByAsset.get(assetId) ?? 0) + 1,
        );

        if (!CLOSED_DEFECT_STATUSES.has(itemResult.defect.status)) {
          openDefectCountByAsset.set(
            assetId,
            (openDefectCountByAsset.get(assetId) ?? 0) + 1,
          );
        }
      }
    }

    for (const asset of assets) {
      sheet.addRow({
        pencawangCode: substation.code,
        pencawangName: sanitizeText(substation.name),
        assetCode: sanitizeText(asset.assetCode),
        assetName: sanitizeText(asset.name),
        assetType: asset.assetType
          ? `${asset.assetType.code} - ${asset.assetType.name}`
          : '',
        status: asset.status,
        latitude: asset.latitude ?? '',
        longitude: asset.longitude ?? '',
        inspectionCount: inspectionCountByAsset.get(asset.id) ?? 0,
        defectCount: defectCountByAsset.get(asset.id) ?? 0,
        openDefectCount: openDefectCountByAsset.get(asset.id) ?? 0,
        createdAt: formatDateTime(asset.createdAt),
      });
    }

    styleHeader(sheet);
  }

  private buildInspectionResultsSheet(
    workbook: Workbook,
    substation: SubstationSummary,
    inspections: InspectionRecord[],
  ): void {
    const sheet = workbook.addWorksheet('Inspection Results');
    sheet.columns = [
      { header: 'Pencawang Code', key: 'pencawangCode', width: 16 },
      { header: 'Asset Code', key: 'assetCode', width: 18 },
      { header: 'Asset Type', key: 'assetType', width: 16 },
      { header: 'Inspection ID', key: 'inspectionId', width: 38 },
      { header: 'Inspection Date (MYT)', key: 'inspectionDate', width: 20 },
      { header: 'Submitted (MYT)', key: 'submittedAt', width: 18 },
      { header: 'Inspector', key: 'inspector', width: 22 },
      { header: 'Template', key: 'template', width: 26 },
      { header: 'Cycle', key: 'cycle', width: 8 },
      { header: 'Visit Type', key: 'visitType', width: 14 },
      { header: 'Source', key: 'source', width: 12 },
      { header: 'Item Key', key: 'itemKey', width: 20 },
      { header: 'Item Label', key: 'itemLabel', width: 32 },
      { header: 'Input Type', key: 'inputType', width: 14 },
      { header: 'Outcome', key: 'outcome', width: 12 },
      { header: 'Value', key: 'value', width: 24 },
      { header: 'Is Defect', key: 'isDefect', width: 11 },
      { header: 'Severity', key: 'severity', width: 12 },
      { header: 'Remark', key: 'remark', width: 36 },
    ];

    for (const inspection of inspections) {
      const base = {
        pencawangCode: substation.code,
        assetCode: sanitizeText(inspection.asset.assetCode),
        assetType: inspection.asset.assetType?.code ?? '',
        inspectionId: inspection.id,
        inspectionDate: formatDateTime(inspection.createdAt),
        submittedAt: formatDateTime(inspection.submittedAt),
        inspector: sanitizeText(inspection.createdBy?.name),
        template: inspection.template
          ? `${inspection.template.name} v${inspection.template.version}`
          : '',
        cycle: inspection.inspectionCycle,
        visitType: inspection.siteVisit?.visitType ?? '',
      };

      // InspectionItemResult — checklist outcome (PASS/FAIL/NA) + defect flag.
      for (const itemResult of inspection.itemResults) {
        sheet.addRow({
          ...base,
          source: 'Checklist',
          itemKey: '',
          itemLabel: sanitizeText(itemResult.label),
          inputType: '',
          outcome: itemResult.result,
          value: '',
          isDefect: itemResult.isDefect ? 'Yes' : 'No',
          severity: itemResult.severity ?? '',
          remark: sanitizeText(itemResult.remark),
        });
      }

      // InspectionResult — typed readings/values captured against template items.
      const sortedResults = [...inspection.results].sort(
        (left, right) =>
          (left.templateItem?.sortOrder ?? 0) -
          (right.templateItem?.sortOrder ?? 0),
      );

      for (const result of sortedResults) {
        sheet.addRow({
          ...base,
          source: 'Reading',
          itemKey: sanitizeText(result.templateItem?.key),
          itemLabel: sanitizeText(result.templateItem?.label),
          inputType: result.templateItem?.inputType ?? '',
          outcome: '',
          value: readingValue(result),
          isDefect: '',
          severity: '',
          remark: '',
        });
      }
    }

    styleHeader(sheet);
  }

  private buildDefectsSheet(
    workbook: Workbook,
    substation: SubstationSummary,
    inspections: InspectionRecord[],
  ): void {
    const sheet = workbook.addWorksheet('Defects');
    sheet.columns = [
      { header: 'Pencawang Code', key: 'pencawangCode', width: 16 },
      { header: 'Asset Code', key: 'assetCode', width: 18 },
      { header: 'Asset Type', key: 'assetType', width: 16 },
      { header: 'Inspection ID', key: 'inspectionId', width: 38 },
      { header: 'Inspection Date (MYT)', key: 'inspectionDate', width: 20 },
      { header: 'Inspector', key: 'inspector', width: 22 },
      { header: 'Defect ID', key: 'defectId', width: 38 },
      { header: 'Item Label', key: 'itemLabel', width: 32 },
      { header: 'Severity', key: 'severity', width: 12 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Lifecycle', key: 'lifecycle', width: 20 },
      { header: 'Resolution', key: 'resolution', width: 20 },
      { header: 'Assigned To', key: 'assignedTo', width: 22 },
      { header: 'Verified By', key: 'verifiedBy', width: 20 },
      { header: 'Action Remark', key: 'actionRemark', width: 34 },
      { header: 'Due (MYT)', key: 'dueDate', width: 18 },
      { header: 'Resolved (MYT)', key: 'resolvedAt', width: 18 },
      { header: 'Closed (MYT)', key: 'closedAt', width: 18 },
      { header: 'Created (MYT)', key: 'createdAt', width: 18 },
      { header: 'Evidence Photos', key: 'evidenceCount', width: 16 },
    ];

    for (const inspection of inspections) {
      for (const itemResult of inspection.itemResults) {
        const defect = itemResult.defect;
        if (!defect) {
          continue;
        }

        const assignedTo =
          defect.assignedToUser?.name ?? defect.assignedToTeam?.name ?? '';

        sheet.addRow({
          pencawangCode: substation.code,
          assetCode: sanitizeText(inspection.asset.assetCode),
          assetType: inspection.asset.assetType?.code ?? '',
          inspectionId: inspection.id,
          inspectionDate: formatDateTime(inspection.createdAt),
          inspector: sanitizeText(inspection.createdBy?.name),
          defectId: defect.id,
          itemLabel: sanitizeText(itemResult.label),
          severity: defect.severity,
          status: defect.status,
          lifecycle: defect.lifecycleStatus ?? '',
          resolution: defect.resolutionOutcome ?? '',
          assignedTo: sanitizeText(assignedTo),
          verifiedBy: sanitizeText(defect.verifiedByUser?.name),
          actionRemark: sanitizeText(defect.actionRemark),
          dueDate: formatDateTime(defect.dueDate),
          resolvedAt: formatDateTime(defect.resolvedAt),
          closedAt: formatDateTime(defect.closedAt),
          createdAt: formatDateTime(defect.createdAt),
          evidenceCount: defect.evidenceImages.length,
        });
      }
    }

    styleHeader(sheet);
  }

  private buildPhotosSheet(
    workbook: Workbook,
    substation: SubstationSummary,
    inspections: InspectionRecord[],
  ): void {
    const sheet = workbook.addWorksheet('Photo URLs');
    sheet.columns = [
      { header: 'Pencawang Code', key: 'pencawangCode', width: 16 },
      { header: 'Asset Code', key: 'assetCode', width: 18 },
      { header: 'Inspection ID', key: 'inspectionId', width: 38 },
      { header: 'Source', key: 'source', width: 26 },
      { header: 'Defect ID', key: 'defectId', width: 38 },
      { header: 'File Name', key: 'fileName', width: 28 },
      { header: 'URL', key: 'url', width: 52 },
      { header: 'Latitude', key: 'latitude', width: 14 },
      { header: 'Longitude', key: 'longitude', width: 14 },
      { header: 'Captured (MYT)', key: 'capturedAt', width: 18 },
      { header: 'Note', key: 'note', width: 30 },
    ];

    for (const inspection of inspections) {
      const assetCode = sanitizeText(inspection.asset.assetCode);

      // InspectionImage — dedicated inspection photos (GPS + capture time).
      for (const image of inspection.inspectionImages) {
        sheet.addRow({
          pencawangCode: substation.code,
          assetCode,
          inspectionId: inspection.id,
          source: 'Inspection Photo',
          defectId: '',
          fileName: sanitizeText(image.filename),
          url: resolveImageUrl(image.url, null),
          latitude: image.latitude ?? '',
          longitude: image.longitude ?? '',
          capturedAt: formatDateTime(image.timestamp ?? image.createdAt),
          note: '',
        });
      }

      // Image — generic image records linked to the inspection.
      for (const image of inspection.images) {
        sheet.addRow({
          pencawangCode: substation.code,
          assetCode,
          inspectionId: inspection.id,
          source: 'Inspection Image',
          defectId: '',
          fileName: sanitizeText(image.fileName),
          url: resolveImageUrl(image.url, image.storageKey),
          latitude: '',
          longitude: '',
          capturedAt: formatDateTime(image.createdAt),
          note: '',
        });
      }

      // DefectEvidenceImage — maintenance / closure proof photos.
      for (const itemResult of inspection.itemResults) {
        const defect = itemResult.defect;
        if (!defect) {
          continue;
        }

        for (const evidence of defect.evidenceImages) {
          sheet.addRow({
            pencawangCode: substation.code,
            assetCode,
            inspectionId: inspection.id,
            source: `Defect Evidence (${evidence.evidenceType})`,
            defectId: defect.id,
            fileName: sanitizeText(evidence.fileName),
            url: resolveImageUrl(evidence.url, evidence.storageKey),
            latitude: evidence.latitude ?? '',
            longitude: evidence.longitude ?? '',
            capturedAt: formatDateTime(evidence.timestamp ?? evidence.createdAt),
            note: sanitizeText(evidence.note),
          });
        }
      }
    }

    styleHeader(sheet);
  }
}

function styleHeader(sheet: Worksheet): void {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F172A' },
  };
  header.alignment = { vertical: 'middle' };
  header.commit();
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

/** Normalise a label for matching (same scheme as the importer's header match). */
function normLabel(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

/** Recover the original AppSheet UNIQUEID from a stored externalRef. */
function reverseExternalRef(ref: string | null | undefined): string {
  if (!ref) {
    return '';
  }
  const prefix = 'appsheet:savr-klb:';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function buildFilename(code: string): string {
  const safeCode =
    (code || 'pencawang')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'pencawang';

  return `ascure-pencawang-${safeCode}-${formatDate(new Date())}.xlsx`;
}

/**
 * Mitigates spreadsheet formula injection: free-text values that begin with a
 * formula trigger (= + - @, tab, CR) are prefixed with a single quote so Excel
 * treats them as literal text.
 */
function sanitizeText(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }

  const text = String(value);

  if (/^[=+\-@\t\r]/.test(text)) {
    return `'${text}`;
  }

  return text;
}

/** Times are rendered in Malaysia time (MYT, UTC+8 — no DST). */
function formatDateTime(value: Date | null | undefined): string {
  if (!value) {
    return '';
  }

  const myt = new Date(value.getTime() + 8 * 60 * 60 * 1000);
  return `${myt.toISOString().slice(0, 10)} ${myt.toISOString().slice(11, 16)}`;
}

function formatDate(value: Date | null | undefined): string {
  if (!value) {
    return '';
  }

  const myt = new Date(value.getTime() + 8 * 60 * 60 * 1000);
  return myt.toISOString().slice(0, 10);
}

type RecordedResult = {
  valueText: string | null;
  valueNumber: Prisma.Decimal | null;
  valueBoolean: boolean | null;
  valueJson: unknown;
  // Optional: the masterlist export's rows don't fetch the date columns (its
  // fixed SAVR-KLB layout has no date items); the template-driven exports do.
  valueDate?: Date | null;
  valueDateTime?: Date | null;
};

/**
 * True when this InspectionResult row still carries any recorded value. A row
 * whose every column is blank is a value the office CLEARED — and the verdict
 * follows the value (same rule as overlayItemResult in assets.service), so
 * verdict-driven cells and defect marks treat such an item as withdrawn.
 */
function hasRecordedValue(result: RecordedResult): boolean {
  return Boolean(
    result.valueText?.trim() ||
      result.valueNumber != null ||
      result.valueBoolean != null ||
      result.valueDate != null ||
      result.valueDateTime != null ||
      (Array.isArray(result.valueJson) && result.valueJson.length > 0),
  );
}

/**
 * A template-driven export column. SELECT / MULTI_SELECT columns carry their
 * options so the sheet can render TNB's one-hot MATRIX layout — the item name
 * merged across one sub-column per answer, and a "1" mark under the answer the
 * crew picked — instead of a free-text value cell. (This is how the official
 * TNB SAVT checklist reads: e.g. "Cable Tray" spans "Keadaan Baik | Perlu
 * Tukar | Tiada Cable Tray", and each pole's row marks exactly one of them.)
 */
type TemplateExportColumn = {
  label: string;
  sortOrder: number;
  inputType: InspectionItemInputType;
  itemIds: Set<string>;
  /**
   * One entry per distinct ANSWER (deduped by normalized label across template
   * versions); `values` collects every stored value that answer has ever
   * carried. Old SAVT templates stored "KEADAAN BAIK | NO DEFECT" (value
   * NO DEFECT), the corrected ones store the label itself — matching by the
   * label's value SET lets poles surveyed under either version mark the same
   * sub-column.
   */
  options: { label: string; values: string[] }[] | null;
};

function isMatrixColumn(column: TemplateExportColumn): boolean {
  return (
    (column.inputType === InspectionItemInputType.SELECT ||
      column.inputType === InspectionItemInputType.MULTI_SELECT) &&
    (column.options?.length ?? 0) > 0
  );
}

/**
 * The FLAT checklist layout (the original, pre-matrix format): ONE bold header
 * row — meta columns then one column per checklist item — and each pole's row
 * carries the ANSWER TEXT in the item's cell ("KEADAAN BAIK", "PERLU CAT
 * SEMULA", …) via resolveTemplateCell. The DC team reviewed the TNB one-hot
 * matrix (writeTemplateMatrixHeader below) on real SAVT deliverables and asked
 * for this format back (2026-08-24); the matrix writer stays for the
 * per-Pencawang dynamic export.
 */
function writeTemplateFlatHeader(
  sheet: Worksheet,
  metaHeaders: string[],
  columns: TemplateExportColumn[],
  // Appended AFTER the item columns so the item layout stays untouched.
  trailingHeaders: string[] = [],
): void {
  sheet.addRow([
    ...metaHeaders,
    ...columns.map((column) => column.label),
    ...trailingHeaders,
  ]);
  sheet.getRow(1).font = { bold: true };
  const trailingStart = sheet.columnCount - trailingHeaders.length;
  sheet.columns.forEach((column, index) => {
    column.width =
      index < metaHeaders.length || index >= trailingStart ? 18 : 16;
  });
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

/** One pole's item cells for the flat layout: every column resolves to its
 *  recorded value via resolveTemplateCell (a dropdown prints the picked answer
 *  text, not a 1-mark). */
function templateFlatCells(
  columns: TemplateExportColumn[],
  resultByItemId: ReadonlyMap<string, RecordedResult>,
  verdictByItemId: ReadonlyMap<string, InspectionItemResultValue>,
): (string | number)[] {
  return columns.map((column) => {
    let result: RecordedResult | undefined;
    let verdict: InspectionItemResultValue | undefined;
    for (const id of column.itemIds) {
      if (!result) result = resultByItemId.get(id);
      if (!verdict) verdict = verdictByItemId.get(id);
    }
    return resolveTemplateCell(column.inputType, result, verdict);
  });
}

/**
 * Two-row TNB-style header: meta cells merged vertically; each matrix item's
 * name merged across its answer sub-columns with the answer labels rotated 90°
 * beneath (narrow columns); non-matrix items keep a single merged cell.
 */
function writeTemplateMatrixHeader(
  sheet: Worksheet,
  metaHeaders: string[],
  columns: TemplateExportColumn[],
  // Appended AFTER the item columns so the item layout stays untouched.
  trailingHeaders: string[] = [],
): void {
  const row1: string[] = [...metaHeaders];
  const row2: string[] = metaHeaders.map(() => '');
  for (const column of columns) {
    if (isMatrixColumn(column)) {
      column.options!.forEach((option, index) => {
        row1.push(index === 0 ? column.label : '');
        row2.push(option.label);
      });
    } else {
      row1.push(column.label);
      row2.push('');
    }
  }
  for (const trailing of trailingHeaders) {
    row1.push(trailing);
    row2.push('');
  }
  sheet.addRow(row1);
  sheet.addRow(row2);
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(2).font = { bold: true };
  sheet.getRow(2).height = 95;

  let columnIndex = 1;
  for (let meta = 0; meta < metaHeaders.length; meta++) {
    sheet.mergeCells(1, columnIndex, 2, columnIndex);
    sheet.getCell(1, columnIndex).alignment = {
      vertical: 'middle',
      wrapText: true,
    };
    sheet.getColumn(columnIndex).width = 18;
    columnIndex += 1;
  }
  for (const column of columns) {
    if (isMatrixColumn(column)) {
      const span = column.options!.length;
      if (span > 1) {
        sheet.mergeCells(1, columnIndex, 1, columnIndex + span - 1);
      }
      sheet.getCell(1, columnIndex).alignment = {
        horizontal: 'center',
        vertical: 'middle',
        wrapText: true,
      };
      for (let sub = 0; sub < span; sub++) {
        const cell = sheet.getRow(2).getCell(columnIndex + sub);
        cell.alignment = {
          textRotation: 90,
          vertical: 'bottom',
          horizontal: 'center',
        };
        sheet.getColumn(columnIndex + sub).width = 5;
      }
      columnIndex += span;
    } else {
      sheet.mergeCells(1, columnIndex, 2, columnIndex);
      sheet.getCell(1, columnIndex).alignment = {
        vertical: 'middle',
        wrapText: true,
      };
      sheet.getColumn(columnIndex).width = 16;
      columnIndex += 1;
    }
  }
  for (let trailing = 0; trailing < trailingHeaders.length; trailing++) {
    sheet.mergeCells(1, columnIndex, 2, columnIndex);
    sheet.getCell(1, columnIndex).alignment = {
      vertical: 'middle',
      wrapText: true,
    };
    sheet.getColumn(columnIndex).width = 18;
    columnIndex += 1;
  }
  sheet.views = [{ state: 'frozen', ySplit: 2 }];
}

/**
 * One pole's item cells for the matrix layout: a matrix column writes 1 under
 * the picked answer (MULTI_SELECT marks every pick; a cleared or unanswered
 * item marks nothing); every other column keeps its value cell via
 * resolveTemplateCell.
 */
function templateMatrixCells(
  columns: TemplateExportColumn[],
  resultByItemId: ReadonlyMap<string, RecordedResult>,
  verdictByItemId: ReadonlyMap<string, InspectionItemResultValue>,
): (string | number)[] {
  const cells: (string | number)[] = [];
  for (const column of columns) {
    let result: RecordedResult | undefined;
    let verdict: InspectionItemResultValue | undefined;
    for (const id of column.itemIds) {
      if (!result) result = resultByItemId.get(id);
      if (!verdict) verdict = verdictByItemId.get(id);
    }
    if (isMatrixColumn(column)) {
      const picked = new Set<string>();
      if (result) {
        if (Array.isArray(result.valueJson)) {
          for (const entry of result.valueJson) {
            if (typeof entry === 'string') picked.add(entry.trim());
          }
        }
        const text = result.valueText?.trim();
        if (text) picked.add(text);
      }
      for (const option of column.options!) {
        cells.push(option.values.some((value) => picked.has(value)) ? 1 : '');
      }
    } else {
      cells.push(resolveTemplateCell(column.inputType, result, verdict));
    }
  }
  return cells;
}

/**
 * Resolve a single template-driven report cell by field type. (IMAGE items are
 * excluded from the report upstream, so they never reach here.)
 * - BOOLEAN: YES (defect / FAIL) or NO (no defect / PASS); N/A or unanswered →
 *   blank. Driven by the PASS/FAIL/NA verdict, NOT valueBoolean — valueBoolean
 *   is an inverse "passed?" flag (true = PASS), so reading it directly inverts.
 * - MULTI_SELECT: the chosen values, comma-separated.
 * - OCR / NUMBER / READING: the keyed-in number.
 * - TEXT / SELECT (dropdown) / DATE / DATETIME / GPS / JSON: the value verbatim.
 */
function resolveTemplateCell(
  inputType: InspectionItemInputType,
  result: RecordedResult | undefined,
  verdict: InspectionItemResultValue | undefined,
): string {
  switch (inputType) {
    case InspectionItemInputType.BOOLEAN:
      // A cleared value withdraws the verdict — a row exists but is blank, so
      // the frozen PASS/FAIL must not resurface here (the system shows blank).
      if (result && !hasRecordedValue(result)) return '';
      if (verdict === InspectionItemResultValue.FAIL) return 'YES';
      if (verdict === InspectionItemResultValue.PASS) return 'NO';
      return ''; // NA or unanswered → blank

    case InspectionItemInputType.MULTI_SELECT: {
      const json = result?.valueJson;
      const picks = Array.isArray(json) ? json.map((v) => String(v)) : [];
      // v1 "Other (free text)" rides in valueText alongside the picks; append it.
      const other = result?.valueText?.trim() ? result.valueText.trim() : '';
      const parts = other ? [...picks, other] : picks;
      if (parts.length > 0) {
        return sanitizeText(parts.join(', '));
      }
      return sanitizeText(result?.valueText ?? '');
    }

    case InspectionItemInputType.OCR:
    case InspectionItemInputType.NUMBER:
    case InspectionItemInputType.READING:
      if (result?.valueText && result.valueText.trim()) {
        return sanitizeText(result.valueText);
      }
      if (result?.valueNumber != null) {
        return String(result.valueNumber.toNumber());
      }
      return '';

    default: {
      // TEXT, SELECT (dropdown), DATE, DATETIME, GPS, JSON → recorded value,
      // read in the shared checklistResultValue priority (text, number, dates,
      // multi-select picks) so the cell matches what every screen shows.
      if (result?.valueText != null && result.valueText !== '') {
        return sanitizeText(result.valueText);
      }
      if (result?.valueNumber != null) {
        return String(result.valueNumber.toNumber());
      }
      if (result?.valueDate != null) {
        return formatDate(result.valueDate);
      }
      if (result?.valueDateTime != null) {
        return formatDateTime(result.valueDateTime);
      }
      const json = result?.valueJson;
      if (Array.isArray(json)) {
        return sanitizeText(json.map((v) => String(v)).join(', '));
      }
      return '';
    }
  }
}

/**
 * Owner's fixed SAVR checklist arrangement ("SUSUNAN UNTUK ML DOWNLOAD",
 * 2026-06-22): the exact column order for the "Download Checklist" export,
 * applied to every SAVR mainhead except KUANTAN (which uses its own fixed list,
 * KUANTAN_FIXED_ITEM_LABELS). Item columns are matched to the live template items
 * by normalized label, so these item headers must match the checklist item
 * labels verbatim (whitespace-insensitive). Photo (IMAGE) values are not
 * embedded — the GAMBAR KELEGAAN columns surface the OCR reading.
 */
const SAVR_FIXED_META_HEADERS = [
  'MAINHEAD',
  'TEAM',
  'DATE',
  // Who collected the pole (the inspection's creator) — client needs
  // per-person / per-day / per-team tallies straight off the checklist.
  // QR pipelines map columns by header name, so the insert is safe there.
  'INSPECTOR',
  'LOCATION',
  'Pencawang Code',
  'Pencawang Name',
  'NO TIANG RONDAAN',
  'NO TIANG LAMA',
];

const SAVR_FIXED_ITEM_LABELS = [
  'JENIS TIANG',
  'SAIZ TIANG',
  'ABC (SPAN) - 3 X 185',
  'ABC (SPAN) - 3 X 95',
  'BARE (SPAN) - 7 /173 (3 PHASE)',
  'BARE (SPAN) - 7 /122 (SINGLE PHASE)',
  'BARE (SPAN) - 3 /132',
  'ABC (SPAN) - 3 X 16',
  'ABC (SPAN) - 1 X 16',
  'PVC (SPAN) - 9 /064 (3 PHASE)',
  'PVC (SPAN) - 7 /083 (SINGLE PHASE)',
  'PVC (SPAN) - 7 /044',
  'TIANG - REPUT / RETAK',
  'TIANG - CONDONG',
  'TIANG - NO. TIANG PUDAR / TIADA',
  'TALIAN (UTAMA / SERVIS) - PENGGUNAAN IPC / MARUKU  JOINT BAGI SAMBUNGAN TENGAH',
  'TALIAN (UTAMA / SERVIS) - PERLU RENTIS',
  'TALIAN (UTAMA / SERVIS) - TIDAK PATUH GROUND CLEARANCE',
  'UMBANG - KENDUR / PUTUS',
  'UMBANG - ULAN (CREEPERS)',
  'UMBANG - TIADA STAY INSULATOR / ROSAK',
  'UMBANG - STAY PLATE / PANGKAL STAY TERBONGKAH',
  'UMBANG - TERBANG / SUPPORT POLE',
  'IPC - KESAN BAKAR',
  'IPC - TIDAK CUKUP',
  'BLACK BOX - KESAN BAKAR',
  'BIL BLACK BOX',
  'JUMPER - TIADA UV SLEEVE',
  'JUMPER - KESAN BAKAR',
  'PENANGKAP KILAT - ROSAK',
  'SERVIS - TALIAN SERVIS BERADA DI ATAS BUMBUNG',
  'SERVIS - WON PIECE TANGGAL',
  'BILANGAN SERVIS MELIBATKAN 1 PENGGUNA SAHAJA',
  'PEMBUMIAN - TIADA SAMBUNGAN KE NEUTRAL',
  'PAPAN TANDA  -  OFF POINT / BEKALAN DUA HALA - PAPAN TANDA PUDAR / ROSAK / TIADA',
  'SESALUR KAKI LIMA - WAYAR TANGGAL',
  'SESALUR KAKI LIMA - DALAM RUMAH / RENOVATION',
  'SESALUR KAKI LIMA - JUNCTION BOX / IPC',
  'SESALUR KAKI LIMA - JUNCTION BOX TANGGAL / KESAN BAKAR',
  'BIL LVPT CAP BANK',
  'CATITAN',
  'GAMBAR KELEGAAN 1',
  'KEADAAN DI TAPAK 1',
  'GAMBAR KELEGAAN 2',
  'KEADAAN DI TAPAK 2',
  'GAMBAR KELEGAAN 3',
  'KEADAAN DI TAPAK 3',
  'KAWASAN - LAIN - LAIN (SILA NYATAKAN)',
];

/**
 * KUANTAN's fixed checklist arrangement — the exact column order for KUANTAN's
 * "Download Checklist" export, taken verbatim from the owner's PE_DC_TESTING
 * sample (2026-06-27). Like SAVR_FIXED_ITEM_LABELS, item columns map to the live
 * template items by normalized label, so these headers must match the KUANTAN
 * checklist item labels verbatim (whitespace-insensitive); the meta columns
 * reuse SAVR_FIXED_META_HEADERS.
 */
const KUANTAN_FIXED_ITEM_LABELS = [
  'TIANG - NO. TIANG PUDAR / TIADA',
  'TIANG - REPUT / RETAK',
  'TIANG - CONDONG',
  'TIANG - KEPERLUAN UMBANG',
  'JENIS TIANG',
  'SAIZ TIANG',
  'ABC (SPAN) - 3 X 185',
  'ABC (SPAN) - 3 X 95',
  'BILANGAN SERVIS MELIBATKAN 1 PENGGUNA SAHAJA',
  'BARE (SPAN) - 7 /173 (3 PHASE)',
  'BARE (SPAN) - 7 /122 (SINGLE PHASE)',
  'BARE (SPAN) - 3 /132',
  'ABC (SPAN) - 3 X 16',
  'ABC (SPAN) - 1 X 16',
  'PVC (SPAN) - 9 /064 (3 PHASE)',
  'PVC (SPAN) - 7 /083 (SINGLE PHASE)',
  'PVC (SPAN) - 7 /044',
  'CATITAN',
  'BLACK BOX - KESAN BAKAR',
  'BLACK BOX - USANG / LAMA',
  'BLACK BOX - BOLEH DICAPAI (<3.5 METER)',
  'BIL BLACK BOX',
  'AKSESORI - SADDLE LINE TAP PADA TALIAN ABC',
  'AKSESORI - SUSPENSION CLAMP (A) PATAH / TERBALIK (C) / TIADA (C)',
  'AKSESORI - DEAD END CLAMP PATAH / TERBALIK',
  'AKSESORI - CABLE TIE',
  'UMBANG - TERBANG / SUPPORT POLE',
  'UMBANG - KENDUR / PUTUS',
  'UMBANG - TIADA STAY INSULATOR / ROSAK',
  'UMBANG - STAY PLATE / PANGKAL STAY TERBONGKAH',
  'PENANGKAP KILAT - ROSAK',
  'PEMBUMIAN - EARTHING CONNECTED PADA DEVICE & AKSESORI',
  'PEMBUMIAN - TIADA SAMBUNGAN KE NEUTRAL',
  'PEMBUMIAN - TIDAK MENGGUNAKAN IPC ABC - BARE',
  'SAMBUNGAN UG-OH / JUMPER - TIADA TRANSITION JOINT (MENGGUNAKAN IPC)',
  'SAMBUNGAN UG-OH / JUMPER - TIADA UV SLEEVE',
  'SAMBUNGAN UG-OH / JUMPER - KESAN BAKAR',
  'SAMBUNGAN UG-OH / JUMPER - PAIP KABEL ROSAK / TIDAK STANDARD / TIADA PAIP',
  'PAPAN TANDA  -  OFF POINT / BEKALAN DUA HALA - PAPAN TANDA PUDAR / ROSAK / TIADA',
  'BIL LVPT CAP BANK',
  'IPC - BILANGAN IPC NEUTRAL KURANG 2 NOS',
  'IPC - TIUP PEMATI (END CAP) TIADA / TIDAK DIPASANG',
  'IPC - IPC KESAN BAKAR TERBALIK / TIDAK MENCUKUPI (NEUTRAL)',
  'LAMPU JALAN - SAMBUNGAN IPC DI SERVIS (TINDAKAN TEAM SL)',
  'LAIN-LAIN - HAZARD BIO (TEBUAN, ETC.)',
  'SERVIS - METER BOX ROSAK DI TIANG',
  'TALIAN (UTAMA / SERVIS) - PENGGUNAAN IPC / MARUKU  JOINT BAGI SAMBUNGAN TENGAH',
  'TALIAN (UTAMA / SERVIS) - TIDAK PATUH GROUND CLEARANCE',
  'TALIAN (UTAMA / SERVIS) - PERLU RESLEEVE',
  'TALIAN (UTAMA / SERVIS) - CROSSING JLN YG BERISIKO TIDAK MENGGUNAKAN WIRE MASSENGER',
  'TALIAN (UTAMA / SERVIS) - UZUR / USANG',
  'TALIAN (UTAMA / SERVIS) - TALIAN ATAS DIRENTANG MELINTASI / BERSENTUHAN BUMBUNG',
  'RENTIS - PERLU RENTIS.   (A) MELINTASI JALAN UTAMA, (B) BAHU JALAN, (C) JALAN TIDAK DIMASUKI KENDERAAN',
  'RENTIS - ULAN (CREEPERS)',
  'SERVIS - TALIAN SERVIS BERSENTUHAN PADA BUMBUNG',
  'SERVIS - SERVIS KENA ZINK',
  'SERVIS - WON PIECE TANGGAL',
  'SESALUR KAKI LIMA - WAYAR TANGGAL',
  'SESALUR KAKI LIMA - JUNCTION BOX TANGGAL / KESAN BAKAR',
  'SESALUR KAKI LIMA - USIKAN PENGGUNA',
  'SERVIS - SERVIS TERBIAR / TIDAK DIGUNAKAN',
  'SERVIS - USANG / LAMA',
  'GAMBAR KELEGAAN 1',
  'KEADAAN DI TAPAK 1',
  'GAMBAR KELEGAAN 2',
  'KEADAAN DI TAPAK 2',
  'GAMBAR KELEGAAN 3',
  'KEADAAN DI TAPAK 3',
  'KAWASAN - LAIN - LAIN (SILA NYATAKAN)',
];

/** The mainhead with its own fixed checklist arrangement (KUANTAN_FIXED_ITEM_LABELS). */
const KUANTAN_MAINHEAD_NAME = 'KUANTAN';

/**
 * SAVT route-checklist meta columns (the "few extra columns" before the live SAVT
 * checklist items), taken from the owner's SAMPLE SAVT.xlsx. Functional Location
 * (TO) has no captured source today, so it comes through blank (sample: "can be
 * N/A"). The From details come from the route's check-in (always at the From).
 */
const SAVT_META_HEADERS = [
  'MAINHEAD',
  'TEAM',
  'DATE',
  // Same per-person accountability column as the SAVR fixed layout.
  'INSPECTOR',
  'FUNCTIONAL LOCATION (FROM)',
  'FROM (NAMA PENCAWANG)',
  'FUNCTIONAL LOCATION (TO)',
  'TO (NAMA PENCAWANG)',
  'KOD TIANG',
  'LOCATION',
  'No. Tiang',
  'NO TIANG LAMA',
  // TNB ask 2026-11-16 — GPS distance from the previous pole on the route to
  // this one (lines up with the KELEGAAN reading, which also sits on the TO
  // pole), and a check note when that span looks wrong. Last in the meta block
  // so the DC's existing column order is unchanged.
  'JARAK SPAN (m)',
  'SEMAKAN SPAN',
  // NOTE: no KONGSI DENGAN column — the DC asked for it to be excluded
  // (2026-08-26). A shared-corridor pole still appears in several per-feeder
  // reports by design (docs/PLAN-savt-shared-poles.md); its cross-route codes
  // just aren't printed. The membership data itself is untouched.
];

/** JARAK SPAN (m) + SEMAKAN SPAN cells; blank for pole 1 / no span. */
function savtSpanCells(span: SavtSpan | null): (string | number)[] {
  if (!span) {
    return ['', ''];
  }
  return [span.metres ?? '', savtSpanFlagText(span)];
}

/**
 * SAVT visits on the route owned by this From Pencawang (the pole sync falls
 * back to the visit's Pencawang when it has no From Pencawang).
 */
function savtOwnerVisitWhere(ownerSubstationId: string): Prisma.SiteVisitWhereInput {
  return {
    OR: [
      { fromPencawangId: ownerSubstationId },
      { fromPencawangId: null, substationId: ownerSubstationId },
    ],
  };
}

/** A route matches a selected key: the full "<owner>:<code>" key, or a bare
 *  code (older links / visits without a Pencawang) by code. */
function matchesSavtRouteKeys(
  keys: string[],
  route: { routeKey: string; routeCode: string },
): boolean {
  return keys.some((key) => {
    const parsed = parseSavtRouteKey(key);
    return parsed.ownerSubstationId
      ? key === route.routeKey
      : parsed.routeCode === route.routeCode;
  });
}

/**
 * Strip a SAVT route's "{KOD TIANG} " prefix from a pole's assetCode to recover
 * its No. Tiang (e.g. "MI - KUK 33/1" -> "33/1"). The assetCode prefix is stored
 * uppercased (normalizeOperationalText), so match case-insensitively.
 */
function stripRoutePrefix(assetCode: string, routeCode: string): string {
  const prefix = `${routeCode.trim()} `;
  if (assetCode.toUpperCase().startsWith(prefix.toUpperCase())) {
    return assetCode.slice(prefix.length).trim();
  }
  return assetCode;
}

/**
 * Sort key for a No. Tiang: the leading integer first (so 2 sorts before 10),
 * then the whole string (so "33" precedes its branch "33/1").
 */
function noTiangSortKey(noTiang: string): [number, string] {
  const match = noTiang.match(/^(\d+)/);
  return [match ? parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER, noTiang];
}

/** Whitespace-insensitive, case-insensitive label key for matching. */
function normalizeChecklistLabel(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
}

/**
 * The MAINHEAD a per-Pencawang export belongs to — taken from the inspections'
 * site visit (the linked MAINHEAD record, else the free-text mainhead). Returns
 * the first non-empty one (a Pencawang's inspections share a mainhead).
 */
function resolveExportMainheadName(
  inspections: {
    siteVisit: {
      mainhead: string | null;
      mainheadRecord: { name: string } | null;
    } | null;
  }[],
): string {
  for (const insp of inspections) {
    const name =
      insp.siteVisit?.mainheadRecord?.name ?? insp.siteVisit?.mainhead ?? '';
    if (name && name.trim()) {
      return name;
    }
  }
  return '';
}

function resolveImageUrl(
  url: string | null | undefined,
  storageKey: string | null | undefined,
): string {
  if (url && url.trim()) {
    return url;
  }

  if (storageKey && storageKey.trim()) {
    return `${UPLOADS_URL_PREFIX}/${storageKey.replace(/^\/+/, '')}`;
  }

  return '';
}

function readingValue(result: InspectionResultRecord): string | number {
  if (result.valueText !== null && result.valueText !== undefined) {
    return sanitizeText(result.valueText);
  }

  if (result.valueNumber !== null && result.valueNumber !== undefined) {
    return result.valueNumber.toNumber();
  }

  if (result.valueBoolean !== null && result.valueBoolean !== undefined) {
    return result.valueBoolean ? 'TRUE' : 'FALSE';
  }

  if (result.valueDateTime !== null && result.valueDateTime !== undefined) {
    return formatDateTime(result.valueDateTime);
  }

  if (result.valueDate !== null && result.valueDate !== undefined) {
    return formatDate(result.valueDate);
  }

  if (result.valueJson !== null && result.valueJson !== undefined) {
    return sanitizeText(JSON.stringify(result.valueJson));
  }

  return '';
}
