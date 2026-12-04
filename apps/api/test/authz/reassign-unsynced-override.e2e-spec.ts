import { INestApplication } from '@nestjs/common';
import { createTestApp } from '../utils/test-app';
import { http, login } from '../utils/http';
import { EMAILS, IDS } from '../fixtures/seed-multi-company';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * Reassign "anyway" override (ADR 0002 §4 gate). A team that left with work
 * stuck on a phone (e.g. resigned) would otherwise block reassignment forever,
 * because the gate waits for that phone's unsent count to reach 0. ADMIN or the
 * company MANAGER may pass skipUnsyncedCheck; a SUPERVISOR may not. The skipped
 * members are written into the reassignment's audit reason.
 *
 * Uses its own second Company-A team + visit so other suites' fixtures stay put.
 */
describe('Authz · reassign override when the outgoing team never synced', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const token: Record<string, string> = {};
  const TEAM_A2 = '20000000-0000-4000-8000-0000000000a2';
  const VISIT = '60000000-0000-4000-8000-0000000000f1';

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    token.mgrA = await login(app, EMAILS.mgrA);
    token.supA = await login(app, EMAILS.supA);

    await prisma.team.create({
      data: { id: TEAM_A2, tenantId: IDS.tenant.t1, name: 'Team A2', code: 'TA2', organizationId: IDS.org.a },
    });
    await prisma.teamSupervisor.create({
      data: { teamId: TEAM_A2, supervisorUserId: IDS.user.supA },
    });
    await prisma.siteVisit.create({
      data: {
        id: VISIT,
        tenantId: IDS.tenant.t1,
        teamId: IDS.team.a,
        substationId: IDS.substation.s1,
        createdByUserId: IDS.user.techA,
        organizationId: IDS.org.a,
        status: 'ACTIVE',
        lifecycleStatus: 'DALAM_RONDAAN',
      },
    });
    // techA (Team A) has 1 item stuck on the phone.
    await prisma.user.update({
      where: { id: IDS.user.techA },
      data: { syncPendingCount: 1, syncReportedAt: new Date() },
    });
  }, 30000);

  afterAll(async () => {
    await prisma.user.update({
      where: { id: IDS.user.techA },
      data: { syncPendingCount: 0 },
    });
    await prisma.siteVisit.deleteMany({ where: { id: VISIT } });
    await prisma.teamSupervisor.deleteMany({ where: { teamId: TEAM_A2 } });
    await prisma.team.deleteMany({ where: { id: TEAM_A2 } });
    await app?.close();
  });

  it('without the override: 409 naming who still has unsent work', async () => {
    const res = await http(app, token.mgrA)
      .post(`/api/v1/site-visits/${VISIT}/reassign`)
      .send({ toTeamId: TEAM_A2, reason: 'Team A resigned' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('OUTGOING_TEAM_UNSYNCED');
    expect(res.body.message).toContain('Tech A');
    expect(res.body.pendingMembers).toEqual([
      expect.objectContaining({ name: 'Tech A', syncPendingCount: 1 }),
    ]);
  });

  it('a supervisor cannot use the override (403)', () =>
    http(app, token.supA)
      .post(`/api/v1/site-visits/${VISIT}/reassign`)
      .send({ toTeamId: TEAM_A2, reason: 'Team A resigned', skipUnsyncedCheck: true })
      .expect(403));

  it('the company manager reassigns anyway; the audit reason names the skipped phone', async () => {
    const res = await http(app, token.mgrA)
      .post(`/api/v1/site-visits/${VISIT}/reassign`)
      .send({ toTeamId: TEAM_A2, reason: 'Team A resigned', skipUnsyncedCheck: true });
    expect(res.status).toBeLessThan(300);

    const visit = await prisma.siteVisit.findUnique({ where: { id: VISIT } });
    expect(visit?.teamId).toBe(TEAM_A2);

    const audit = await prisma.siteVisitReassignment.findFirst({ where: { siteVisitId: VISIT } });
    expect(audit?.reason).toContain('Team A resigned');
    expect(audit?.reason).toContain('Reassigned without waiting for sync');
    expect(audit?.reason).toContain('Tech A (1)');
  });
});
