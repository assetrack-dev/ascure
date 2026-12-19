import {
  OperationalScope,
  SiteVisitStatus,
  SurveyLifecycleStatus,
  UserRole,
} from '@prisma/client';
import { ReportsService } from '../../src/reports/reports.service';

/**
 * Reports page, SAVR Pencawang list (2026-12-19). A SAVT route survey is linked
 * to its From Pencawang, so a NEWER route visit used to become the Pencawang's
 * "most recent visit" and replace its SAVR status — PE JELWEL's SAVR survey was
 * In Review but the row read the JWL - KT route's In Progress. The SAVR list
 * must take status / dates / report from SAVR visits only.
 */
const SUB_ID = 'sub-jelwel';

function visit(overrides: Record<string, unknown>) {
  return {
    id: 'v',
    substationId: SUB_ID,
    status: SiteVisitStatus.ACTIVE,
    startedAt: new Date('2026-11-12T05:09:26Z'),
    completedAt: null,
    endedAt: null,
    rondaanSelesaiAt: null,
    laporanSelesaiAt: null,
    archivedAt: null,
    mainhead: null,
    mainheadRecord: null,
    lifecycleStatus: SurveyLifecycleStatus.DALAM_RONDAAN,
    operationalScope: OperationalScope.SAVR,
    checkInLatitude: null,
    checkInLongitude: null,
    reports: [],
    ...overrides,
  };
}

function serviceWith(visits: unknown[]) {
  const prisma = {
    substation: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: SUB_ID,
          code: 'IPH00284',
          refCode: null,
          name: 'PE JELWEL',
          location: null,
          latitude: null,
          longitude: null,
          isActive: true,
          _count: { assets: 126 },
        },
      ]),
    },
    // Returned newest-first, as the real query orders by startedAt desc.
    siteVisit: { findMany: jest.fn().mockResolvedValue(visits) },
  };
  return new ReportsService(prisma as never, {} as never);
}

const admin = { id: 'u1', tenantId: 't1', role: UserRole.ADMIN } as never;

describe('ReportsService.listSubstations — SAVT route visits', () => {
  const savr = visit({
    id: 'savr',
    status: SiteVisitStatus.COMPLETED,
    lifecycleStatus: SurveyLifecycleStatus.RONDAAN_SELESAI,
    startedAt: new Date('2026-11-12T05:09:26Z'),
    rondaanSelesaiAt: new Date('2026-11-27T13:50:38Z'),
    completedAt: new Date('2026-11-27T13:50:38Z'),
    mainhead: 'SAVR MAINHEAD',
    checkInLatitude: 4.1,
    checkInLongitude: 101.1,
  });
  const route = visit({
    id: 'savt',
    operationalScope: OperationalScope.SAVT,
    status: SiteVisitStatus.ACTIVE,
    lifecycleStatus: SurveyLifecycleStatus.DALAM_RONDAAN,
    startedAt: new Date('2026-11-16T01:31:57Z'),
    mainhead: 'ROUTE MAINHEAD',
    checkInLatitude: 9.9,
    checkInLongitude: 109.9,
    reports: [{ id: 'route-report' }],
  });

  it('takes status, dates and report from the SAVR visit, not a newer route', async () => {
    const [row] = await serviceWith([route, savr]).listSubstations(admin);

    expect(row.displayStatus).toBe('IN_REVIEW');
    expect(row.statuses).toEqual([SurveyLifecycleStatus.RONDAAN_SELESAI]);
    expect(row.surveyStartedAt).toEqual(savr.startedAt);
    expect(row.reportVisitId).toBeNull();
    expect(row.hasReport).toBe(false);
    expect(row.mainhead).toBe('SAVR MAINHEAD');
    expect(row.latitude).toBe(4.1);
    expect(row.longitude).toBe(101.1);
  });

  it('a route-only Pencawang has no SAVR status but keeps mainhead + coordinate', async () => {
    const [row] = await serviceWith([route]).listSubstations(admin);

    expect(row.displayStatus).toBeNull();
    expect(row.surveyStartedAt).toBeNull();
    expect(row.reportVisitId).toBeNull();
    expect(row.mainhead).toBe('ROUTE MAINHEAD');
    expect(row.latitude).toBe(9.9);
  });

  it('legacy visits with no scope still count as SAVR', async () => {
    const [row] = await serviceWith([
      visit({ operationalScope: null, lifecycleStatus: SurveyLifecycleStatus.PERLU_PINDAAN }),
    ]).listSubstations(admin);

    expect(row.displayStatus).toBe('NEEDS_AMENDMENT');
  });
});
