import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  FeederKind,
  InspectionCompletionStatus,
  Prisma,
  SwitchState,
  TieEdgeKind,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { feederLineCode, renderNoTiangRondaan } from '../common/rondaan';
import { expectedParentKeyChain, parsePoleCode } from '@ascure/shared-utils';
import { CreateTieEdgeDto } from './dto/create-tie-edge.dto';

const MEMBERSHIP_SELECT = {
  sequenceIndex: true,
  branchSuffix: true,
  fedFromAssetId: true,
  feeder: { select: { code: true, originKind: true, originNumber: true } },
} as const;

// This service is the RONDAAN (LV) network graph. SAVT route feeders live in
// the same tables (a From-Pencawang owns both kinds) but are a different
// domain — always filter memberships to RONDAAN feeders here or SAVT poles
// leak into the Pencawang graph, its isolation math, and the RONDAAN lint.
/** Most Pencawang one area-network request may load (a big Mainhead holds
 *  ~200; a few hundred poles each keeps the payload a few MB). */
const AREA_MAX_SUBSTATIONS = 250;

const RONDAAN_MEMBERSHIPS = {
  where: { feeder: { kind: FeederKind.RONDAAN } },
  select: MEMBERSHIP_SELECT,
} as const;

type RenderablePole = {
  id: string;
  assetCode: string;
  noTiangLama: string | null;
  feederMemberships: {
    sequenceIndex: number;
    branchSuffix: string;
    fedFromAssetId: string | null;
    feeder: { code: string; originKind: string; originNumber: number };
  }[];
};

const POLE_SELECT = {
  id: true,
  assetCode: true,
  noTiangLama: true,
  feederMemberships: RONDAAN_MEMBERSHIPS,
} as const;

/**
 * The route drawing (Lukisan Laluan) classifies checklist items by NORMALIZED
 * LABEL (and key), not by exact key — prod templates were created through
 * different paths (F2 import, admin editor) and their keys differ while the
 * labels crews see are stable ("Cable 185 Nmp", "JUMLAH UMBANG", …).
 * Classification emits CANONICAL keys the admin renderer understands. First
 * pattern that matches wins.
 */
const ROUTE_DRAWING_PATTERNS: Array<{ canonical: string; test: RegExp }> = [
  // Cable classes — the DC drawing's span-colour layers.
  { canonical: 'cable_185_nmp', test: /(CABLE|ABC).*185|185.*NMP/ },
  { canonical: 'cable_95_nmp', test: /(CABLE|ABC).*95(?!.*BARE)|95.*NMP/ },
  { canonical: 'cable_3x16_nmp', test: /3X16/ },
  { canonical: 'cable_1x16_nmp', test: /1X16/ },
  { canonical: 'cable_pvc_9064_4_cable', test: /9064/ },
  { canonical: 'cable_pvc_7083_2_cable_1_cable', test: /7083/ },
  { canonical: 'cable_pvc_7044', test: /7044/ },
  { canonical: 'bare_7173', test: /7173/ },
  { canonical: 'bare_7122', test: /7122/ },
  // Pole annotations the owner wants on the drawing.
  { canonical: 'jumlah_umbang', test: /JUMLAHUMBANG|BILUMBANG/ },
  { canonical: 'jumlah_blackbox', test: /BLACKBOX/ },
  { canonical: 'jumlah_service', test: /JUMLAHSERVICE|BILSERVICE|JUMLAHSERVIS|BILSERVIS/ },
  { canonical: 'saiz_tiang', test: /SAIZTIANG/ },
];

/** Uppercase and strip everything non-alphanumeric so "Cable Pvc (9064) / 4
 *  Cable" and "cable_pvc_9064_4_cable" both normalize comparably. */
function normalizeDrawingText(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

function classifyDrawingItem(key: string, label: string): string | null {
  const haystack = `${normalizeDrawingText(key)} ${normalizeDrawingText(label)}`;
  for (const pattern of ROUTE_DRAWING_PATTERNS) {
    if (pattern.test.test(haystack)) {
      return pattern.canonical;
    }
  }
  return null;
}

@Injectable()
export class NetworkService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The persisted network graph for a Pencawang (north-star §2): feeders, poles
   * (rendered RONDAAN + GPS + fed-from parent), the radial `fed-from` edges, and
   * NOP tie-edges. The schematic + map render this; isolation traverses it.
   */
  async getSubstationNetwork(user: RequestUser, substationId: string) {
    const substation = await this.prisma.substation.findFirst({
      where: { id: substationId, tenantId: user.tenantId },
      select: { id: true, code: true, name: true },
    });
    if (!substation) {
      throw new NotFoundException('Substation not found.');
    }

    const [graph, tieEdges] = await Promise.all([
      this.loadGraph([substationId]),
      this.prisma.networkTieEdge.findMany({
        where: { tenantId: user.tenantId, fromAsset: { substationId } },
        select: { id: true, fromAssetId: true, toAssetId: true, kind: true, switchState: true },
      }),
    ]);

    return {
      substation,
      feeders: graph.feeders,
      poles: graph.poles,
      edges: {
        radial: graph.radial,
        tie: tieEdges.map((edge) => ({
          id: edge.id,
          from: edge.fromAssetId,
          to: edge.toAssetId,
          kind: edge.kind,
          switchState: edge.switchState,
        })),
      },
    };
  }

  /**
   * The Network page's AREA picker (owner ask 2026-11-24): every Mainhead with
   * the Pencawang under it that hold a RONDAAN graph, so the office can load a
   * whole Mainhead (or any set of Pencawang) on one map to check continuity
   * and rerouting. Pencawang with no Mainhead come back under `unassigned`.
   */
  async getNetworkAreas(user: RequestUser) {
    const substations = await this.prisma.substation.findMany({
      where: {
        tenantId: user.tenantId,
        isActive: true,
        assets: { some: { feederMemberships: { some: { feeder: { kind: FeederKind.RONDAAN } } } } },
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        code: true,
        name: true,
        mainhead: { select: { id: true, code: true, name: true } },
        _count: {
          select: {
            assets: {
              where: { feederMemberships: { some: { feeder: { kind: FeederKind.RONDAAN } } } },
            },
          },
        },
      },
    });

    const byMainhead = new Map<
      string,
      {
        id: string;
        code: string | null;
        name: string;
        substations: Array<{ id: string; code: string; name: string; poleCount: number }>;
      }
    >();
    const unassigned: Array<{ id: string; code: string; name: string; poleCount: number }> = [];
    for (const substation of substations) {
      const row = {
        id: substation.id,
        code: substation.code,
        name: substation.name,
        poleCount: substation._count.assets,
      };
      if (!substation.mainhead) {
        unassigned.push(row);
        continue;
      }
      let group = byMainhead.get(substation.mainhead.id);
      if (!group) {
        group = { ...substation.mainhead, substations: [] };
        byMainhead.set(substation.mainhead.id, group);
      }
      group.substations.push(row);
    }

    return {
      maxSubstations: AREA_MAX_SUBSTATIONS,
      mainheads: [...byMainhead.values()].sort((a, b) => a.name.localeCompare(b.name)),
      unassigned,
    };
  }

  /**
   * Several Pencawang on ONE graph (a hand-picked set or a whole Mainhead): the
   * same poles / radial spans as the single-Pencawang graph, every pole and
   * feeder tagged with its Pencawang, plus EVERY tie-edge touching the set —
   * ties into a Pencawang outside the set come with that far pole in
   * `externalPoles`, so the map still shows where the area connects out.
   */
  async getAreaNetwork(
    user: RequestUser,
    selection: { mainheadId: string | null; substationIds: string[]; excludeIds: string[] },
  ) {
    const fromMainhead = selection.mainheadId
      ? await this.prisma.substation.findMany({
          where: {
            tenantId: user.tenantId,
            mainheadId: selection.mainheadId,
            isActive: true,
            assets: {
              some: { feederMemberships: { some: { feeder: { kind: FeederKind.RONDAAN } } } },
            },
          },
          select: { id: true },
        })
      : [];
    const excluded = new Set(selection.excludeIds);
    const ids = [
      ...new Set([...fromMainhead.map((row) => row.id), ...selection.substationIds]),
    ].filter((id) => !excluded.has(id));
    if (ids.length === 0) {
      throw new BadRequestException('Pick at least one Pencawang.');
    }
    if (ids.length > AREA_MAX_SUBSTATIONS) {
      throw new BadRequestException(
        `Up to ${AREA_MAX_SUBSTATIONS} Pencawang at a time — pick fewer.`,
      );
    }
    const substations = await this.prisma.substation.findMany({
      where: { id: { in: ids }, tenantId: user.tenantId },
      select: {
        id: true,
        code: true,
        name: true,
        mainhead: { select: { id: true, name: true } },
      },
      orderBy: [{ name: 'asc' }],
    });
    if (substations.length !== ids.length) {
      throw new NotFoundException('One or more Pencawang were not found.');
    }

    const [graph, tieEdges] = await Promise.all([
      this.loadGraph(ids),
      this.prisma.networkTieEdge.findMany({
        where: {
          tenantId: user.tenantId,
          OR: [
            { fromAsset: { substationId: { in: ids } } },
            { toAsset: { substationId: { in: ids } } },
          ],
        },
        select: {
          id: true,
          fromAssetId: true,
          toAssetId: true,
          kind: true,
          switchState: true,
          fromAsset: { select: { substationId: true } },
          toAsset: { select: { substationId: true } },
        },
      }),
    ]);

    const poleIds = new Set(graph.poles.map((pole) => pole.id));
    const externalIds = [
      ...new Set(
        tieEdges.flatMap((edge) =>
          [edge.fromAssetId, edge.toAssetId].filter((id) => !poleIds.has(id)),
        ),
      ),
    ];
    const externalAssets = externalIds.length
      ? await this.prisma.asset.findMany({
          where: { id: { in: externalIds }, tenantId: user.tenantId },
          select: {
            id: true,
            assetCode: true,
            latitude: true,
            longitude: true,
            substation: { select: { id: true, code: true, name: true } },
            feederMemberships: RONDAAN_MEMBERSHIPS,
          },
        })
      : [];

    return {
      substations: substations.map((substation) => ({
        id: substation.id,
        code: substation.code,
        name: substation.name,
        mainhead: substation.mainhead,
      })),
      feeders: graph.feeders,
      poles: graph.poles,
      externalPoles: externalAssets.map((asset) => ({
        id: asset.id,
        noTiangRondaan: renderNoTiangRondaan(asset.feederMemberships) ?? asset.assetCode,
        latitude: asset.latitude,
        longitude: asset.longitude,
        substation: asset.substation,
      })),
      edges: {
        radial: graph.radial,
        tie: tieEdges.map((edge) => ({
          id: edge.id,
          from: edge.fromAssetId,
          to: edge.toAssetId,
          kind: edge.kind,
          switchState: edge.switchState,
          crossPencawang: edge.fromAsset.substationId !== edge.toAsset.substationId,
        })),
      },
    };
  }

  /**
   * Feeders, poles and radial spans for one or more Pencawang. Every pole and
   * feeder carries its `substationId` so an area view can tell them apart.
   */
  private async loadGraph(substationIds: string[]) {
    const [feeders, assets] = await Promise.all([
      this.prisma.feeder.findMany({
        where: { substationId: { in: substationIds }, kind: FeederKind.RONDAAN },
        select: {
          id: true,
          code: true,
          originKind: true,
          originNumber: true,
          name: true,
          substationId: true,
        },
        orderBy: [{ code: 'asc' }, { originKind: 'asc' }, { originNumber: 'asc' }],
      }),
      this.prisma.asset.findMany({
        where: { substationId: { in: substationIds } },
        select: {
          id: true,
          assetCode: true,
          noTiangLama: true,
          latitude: true,
          longitude: true,
          fedFromAssetId: true,
          substationId: true,
          feederMemberships: RONDAAN_MEMBERSHIPS,
        },
      }),
    ]);

    const poles = assets
      .filter((asset) => asset.feederMemberships.length > 0)
      .map((asset) => ({
        id: asset.id,
        substationId: asset.substationId,
        noTiangRondaan: renderNoTiangRondaan(asset.feederMemberships) ?? asset.assetCode,
        noTiangLama: asset.noTiangLama,
        latitude: asset.latitude,
        longitude: asset.longitude,
        fedFromAssetId: asset.fedFromAssetId,
        // LINE display tokens ("A", "FP1 A") — an origin line is its own line.
        feeders: [...new Set(asset.feederMemberships.map((m) => feederLineCode(m.feeder)))].sort(),
      }));

    const poleIds = new Set(poles.map((pole) => pole.id));
    // Per-feeder radial edges: each pole's parent ON EACH FEEDER it sits on, so a
    // multi-feeder pole yields one edge per feeder (the single Asset.fedFromAssetId
    // could only express one — which collapsed every shared run onto the
    // alphabetically-first feeder). Each edge carries its feeder LINE token.
    //
    // An edge is INFERRED when the parent is not the pole's immediate grammar
    // parent: the poles in between were never recorded on this line (e.g.
    // "FP1 A 47/1" hangs from "FP1 A 43" because 44-47 are missing), so the
    // straight line is not a real span. The page draws those dashed and lists
    // the missing numbers — they were drawn as solid fans before (owner
    // report 2026-11-24, PE KAMPUNG GELUGOR). Keys are per Pencawang: "A 1"
    // exists in every one of them.
    const assetIdByKey = new Map<string, string>();
    const parsedByMembership = new Map<string, ReturnType<typeof parsePoleCode>[number]>();
    for (const asset of assets) {
      for (const m of asset.feederMemberships) {
        const composed = `${feederLineCode(m.feeder)} ${m.sequenceIndex}${m.branchSuffix}`;
        const [parsed] = parsePoleCode(composed).filter((entry) => entry.isValid);
        if (!parsed) continue;
        parsedByMembership.set(`${asset.id}|${composed}`, parsed);
        const key = `${asset.substationId}|${parsed.normalizedKey}`;
        if (!assetIdByKey.has(key)) {
          assetIdByKey.set(key, asset.id);
        }
      }
    }
    const radial = assets.flatMap((asset) =>
      asset.feederMemberships
        .filter((m) => m.fedFromAssetId && poleIds.has(m.fedFromAssetId as string))
        .map((m) => {
          const feeder = feederLineCode(m.feeder);
          const parsed = parsedByMembership.get(
            `${asset.id}|${feeder} ${m.sequenceIndex}${m.branchSuffix}`,
          );
          let missing: string[] = [];
          if (parsed) {
            const chain = expectedParentKeyChain(parsed);
            const parentIndex = chain.findIndex(
              (key) => assetIdByKey.get(`${asset.substationId}|${key}`) === m.fedFromAssetId,
            );
            missing = parentIndex > 0 ? chain.slice(0, parentIndex) : [];
          }
          return {
            from: m.fedFromAssetId as string,
            to: asset.id,
            feeder,
            ...(missing.length > 0
              ? {
                  inferred: true,
                  missingCount: missing.length,
                  // Nearest first; a long jump keeps only a few for the label.
                  missing: missing.slice(0, 6),
                }
              : {}),
          };
        }),
    );

    return {
      // The API speaks LINE tokens: the code the admin renders is "FP1 A" for
      // an origin line — the bare column value stays internal.
      feeders: feeders.map((feeder) => ({
        id: feeder.id,
        code: feederLineCode(feeder),
        name: feeder.name,
        substationId: feeder.substationId,
      })),
      poles,
      radial,
    };
  }

  /**
   * Radial isolation: the poles fed THROUGH `assetId` (its descendants in the
   * fed-from tree) — i.e. what de-energizes if this pole's supply is cut.
   * Breadth-first with a cycle guard. NOP back-feed is not applied here.
   */
  async getDownstream(user: RequestUser, assetId: string) {
    const root = await this.prisma.asset.findFirst({
      where: { id: assetId, tenantId: user.tenantId },
      select: { ...POLE_SELECT, substationId: true },
    });
    if (!root) {
      throw new NotFoundException('Asset not found.');
    }

    const assets = await this.prisma.asset.findMany({
      where: { substationId: root.substationId },
      select: { ...POLE_SELECT, fedFromAssetId: true },
    });

    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const childrenByParent = new Map<string, string[]>();
    for (const asset of assets) {
      if (asset.fedFromAssetId) {
        const siblings = childrenByParent.get(asset.fedFromAssetId) ?? [];
        siblings.push(asset.id);
        childrenByParent.set(asset.fedFromAssetId, siblings);
      }
    }

    const order: string[] = [];
    const seen = new Set<string>([assetId]);
    const queue = [...(childrenByParent.get(assetId) ?? [])];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      order.push(id);
      queue.push(...(childrenByParent.get(id) ?? []));
    }

    return {
      root: this.renderPole(root),
      deEnergizedCount: order.length,
      deEnergized: order.map((id) => this.renderPole(byId.get(id) as RenderablePole)),
    };
  }

  /** Capture a tie-edge (a NOP by default) between two poles — the back-feed
   *  links that make the network more than a set of radial trees (north-star §3). */
  async createTieEdge(user: RequestUser, dto: CreateTieEdgeDto) {
    this.assertCanMutate(user);

    if (dto.fromAssetId === dto.toAssetId) {
      throw new BadRequestException('A tie-edge needs two distinct assets.');
    }
    const endpoints = await this.prisma.asset.findMany({
      where: { id: { in: [dto.fromAssetId, dto.toAssetId] }, tenantId: user.tenantId },
      select: { id: true },
    });
    if (endpoints.length !== 2) {
      throw new NotFoundException('Both tie-edge assets must exist in your tenant.');
    }
    if (dto.deviceAssetId) {
      const device = await this.prisma.asset.findFirst({
        where: { id: dto.deviceAssetId, tenantId: user.tenantId },
        select: { id: true },
      });
      if (!device) {
        throw new NotFoundException('NOP device asset not found.');
      }
    }

    try {
      return await this.prisma.networkTieEdge.create({
        data: {
          tenantId: user.tenantId,
          fromAssetId: dto.fromAssetId,
          toAssetId: dto.toAssetId,
          deviceAssetId: dto.deviceAssetId ?? null,
          kind: dto.kind ?? TieEdgeKind.NOP,
          switchState: dto.switchState ?? SwitchState.OPEN,
          notes: dto.notes ?? null,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A tie-edge of this kind already exists between these assets.');
      }
      throw error;
    }
  }

  /** Open / close a tie-edge (the switching action that drives back-feed). */
  async setTieEdgeState(user: RequestUser, id: string, switchState: SwitchState) {
    this.assertCanMutate(user);
    const edge = await this.prisma.networkTieEdge.findFirst({
      where: { id, tenantId: user.tenantId },
      select: { id: true },
    });
    if (!edge) {
      throw new NotFoundException('Tie-edge not found.');
    }
    return this.prisma.networkTieEdge.update({ where: { id }, data: { switchState } });
  }

  /**
   * Feeder-level isolation (the "killer" view): opening this feeder's breaker
   * de-energizes every pole on it (radial), and the NOP tie-edges with exactly
   * one de-energized endpoint are the back-feed options — closing one re-feeds
   * the dead section from a still-energized neighbour.
   */
  async getFeederIsolation(user: RequestUser, feederId: string) {
    const feeder = await this.prisma.feeder.findFirst({
      // RONDAAN-only: SAVT route isolation is a different electrical question
      // (an HV route de-energizes downstream PENCAWANG, not just poles).
      where: { id: feederId, tenantId: user.tenantId, kind: FeederKind.RONDAAN },
      select: {
        id: true,
        code: true,
        originKind: true,
        originNumber: true,
        name: true,
        substationId: true,
      },
    });
    if (!feeder) {
      throw new NotFoundException('Feeder not found.');
    }

    // Opening this feeder's breaker de-energizes the poles fed ONLY by it. A pole
    // that also sits on another (still-live) feeder keeps power from that feeder —
    // e.g. a shared "B 2 & D 1/1" pole stays live via B when D is opened — so
    // isolating one feeder must NOT drop a feeder it merely shares poles with.
    // (Whole-feeder isolation; the per-feeder fedFromAssetId edges drive partial
    // switch-level isolation, not this.)
    const memberships = await this.prisma.poleFeederMembership.findMany({
      where: {
        feeder: { substationId: feeder.substationId, kind: FeederKind.RONDAAN },
      },
      select: { assetId: true, feederId: true },
    });
    const feederCountByAsset = new Map<string, number>();
    const onThisFeeder = new Set<string>();
    for (const m of memberships) {
      feederCountByAsset.set(m.assetId, (feederCountByAsset.get(m.assetId) ?? 0) + 1);
      if (m.feederId === feederId) {
        onThisFeeder.add(m.assetId);
      }
    }
    const deEnergizedIds = new Set<string>();
    for (const assetId of onThisFeeder) {
      if ((feederCountByAsset.get(assetId) ?? 0) <= 1) {
        deEnergizedIds.add(assetId);
      }
    }

    const deEnergized = deEnergizedIds.size
      ? await this.prisma.asset.findMany({
          where: { id: { in: [...deEnergizedIds] } },
          select: POLE_SELECT,
        })
      : [];

    const tieEdges = deEnergizedIds.size
      ? await this.prisma.networkTieEdge.findMany({
          where: {
            tenantId: user.tenantId,
            OR: [
              { fromAssetId: { in: [...deEnergizedIds] } },
              { toAssetId: { in: [...deEnergizedIds] } },
            ],
          },
          select: {
            id: true,
            kind: true,
            switchState: true,
            fromAssetId: true,
            toAssetId: true,
            fromAsset: { select: POLE_SELECT },
            toAsset: { select: POLE_SELECT },
          },
        })
      : [];

    const backfeed = tieEdges
      .filter((edge) => deEnergizedIds.has(edge.fromAssetId) !== deEnergizedIds.has(edge.toAssetId))
      .map((edge) => {
        const fromDead = deEnergizedIds.has(edge.fromAssetId);
        return {
          tieEdgeId: edge.id,
          kind: edge.kind,
          switchState: edge.switchState,
          deEnergizedPole: this.renderPole(fromDead ? edge.fromAsset : edge.toAsset),
          sourcePole: this.renderPole(fromDead ? edge.toAsset : edge.fromAsset),
        };
      });

    return {
      feeder: { id: feeder.id, code: feederLineCode(feeder), name: feeder.name },
      deEnergizedCount: deEnergized.length,
      deEnergized: deEnergized.map((asset) => this.renderPole(asset)),
      backfeed,
    };
  }

  private renderPole(asset: RenderablePole) {
    return {
      id: asset.id,
      noTiangRondaan: renderNoTiangRondaan(asset.feederMemberships) ?? asset.assetCode,
      noTiangLama: asset.noTiangLama,
    };
  }

  /**
   * The TNB route drawing (Lukisan Laluan): the substation graph PLUS each
   * pole's drawing attributes read from its latest SUBMITTED inspection —
   * cable class per span, stays (umbang), blackboxes and service count, the
   * exact set the owner wants on the sheet (assets only, no defects).
   * Items a template doesn't carry simply come back absent — the drawing
   * shows "Tiada Data Kabel" styling rather than failing.
   */
  async getRouteDrawing(user: RequestUser, substationId: string) {
    const network = await this.getSubstationNetwork(user, substationId);
    const assetIds = network.poles.map((pole) => pole.id);
    if (assetIds.length === 0) {
      return { ...network, drawing: {} };
    }

    // Latest SUBMITTED inspection per pole (newest-first, first seen wins).
    const inspections = await this.prisma.inspection.findMany({
      where: {
        tenantId: user.tenantId,
        assetId: { in: assetIds },
        completionStatus: InspectionCompletionStatus.SUBMITTED,
      },
      orderBy: [{ submittedAt: 'desc' }, { createdAt: 'desc' }],
      select: { id: true, assetId: true },
    });
    const latestByAsset = new Map<string, string>();
    for (const inspection of inspections) {
      if (!latestByAsset.has(inspection.assetId)) {
        latestByAsset.set(inspection.assetId, inspection.id);
      }
    }
    const latestIds = [...latestByAsset.values()];
    const assetByInspection = new Map(
      [...latestByAsset.entries()].map(([assetId, id]) => [id, assetId]),
    );

    // ALL answers of each pole's latest inspection — classification happens
    // here by normalized key+label, so any template naming scheme works.
    const results =
      latestIds.length === 0
        ? []
        : await this.prisma.inspectionResult.findMany({
            where: { inspectionId: { in: latestIds } },
            select: {
              inspectionId: true,
              valueText: true,
              valueNumber: true,
              valueBoolean: true,
              valueJson: true,
              templateItem: { select: { key: true, label: true } },
            },
          });

    const drawing: Record<
      string,
      { items: Record<string, string | number | boolean | unknown> }
    > = {};

    for (const result of results) {
      const assetId = assetByInspection.get(result.inspectionId);
      if (!assetId) continue;
      const canonical = classifyDrawingItem(
        result.templateItem.key,
        result.templateItem.label,
      );
      if (!canonical) continue;
      const value =
        result.valueText ??
        (result.valueNumber != null ? Number(result.valueNumber) : null) ??
        result.valueBoolean ??
        result.valueJson;
      if (value === null || value === undefined || value === '') continue;
      (drawing[assetId] ??= { items: {} }).items[canonical] = value;
    }

    return { ...network, drawing };
  }

  private assertCanMutate(user: RequestUser) {
    if (user.role === UserRole.VIEWER || user.role === UserRole.CLIENT) {
      throw new ForbiddenException('This role is read-only for network actions.');
    }
  }
}
