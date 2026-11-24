import { distanceMetres, type AreaNetwork, type AreaPole } from "@/lib/network";

/**
 * Pure analysis for the Network page's AREA view (owner ask 2026-11-24):
 * several Pencawang on one map to check continuity between them and where
 * power could be rerouted during maintenance / a facility upgrade.
 *
 * Distances are straight-line GPS distances — a hint for planning, never a
 * substitute for checking the ground and TNB's records.
 */

export type LatLng = [number, number];

export function located(pole: { latitude: number | null; longitude: number | null }): pole is {
  latitude: number;
  longitude: number;
} {
  return (
    pole.latitude != null &&
    pole.longitude != null &&
    !(pole.latitude === 0 && pole.longitude === 0)
  );
}

/** Distinct, readable colours for many Pencawang (golden-angle hue walk). */
export function pencawangColor(index: number) {
  const hue = Math.round((index * 137.508) % 360);
  return `hsl(${hue} 72% 46%)`;
}

const FEEDER_PALETTE = [
  "#0F766E",
  "#2563EB",
  "#9333EA",
  "#DB2777",
  "#EA580C",
  "#CA8A04",
  "#DC2626",
  "#65A30D",
];

/** Feeder colour within its own Pencawang (feeder codes repeat across them). */
export function feederColorIndex(code: string, codesInPencawang: string[]) {
  const index = codesInPencawang.indexOf(code);
  return FEEDER_PALETTE[(index < 0 ? 0 : index) % FEEDER_PALETTE.length];
}

/** Spatial hash for "which poles are within D metres" over tens of thousands
 *  of poles — O(n) instead of O(n²). */
class PoleGrid {
  private readonly cells = new Map<string, AreaPole[]>();
  private readonly cellLat: number;
  private readonly cellLng: number;

  constructor(poles: AreaPole[], private readonly metres: number) {
    const sample = poles.find(located);
    const lat0 = sample?.latitude ?? 4;
    this.cellLat = metres / 111_320;
    this.cellLng = metres / (111_320 * Math.max(0.2, Math.cos((lat0 * Math.PI) / 180)));
    for (const pole of poles) {
      if (!located(pole)) continue;
      const key = this.key(pole.latitude, pole.longitude);
      const list = this.cells.get(key);
      if (list) list.push(pole);
      else this.cells.set(key, [pole]);
    }
  }

  private key(lat: number, lng: number) {
    return `${Math.floor(lat / this.cellLat)}:${Math.floor(lng / this.cellLng)}`;
  }

  /** Poles within the radius of a point (excluding `skip`). */
  near(lat: number, lng: number, accept: (pole: AreaPole) => boolean) {
    const cy = Math.floor(lat / this.cellLat);
    const cx = Math.floor(lng / this.cellLng);
    const hits: Array<{ pole: AreaPole; metres: number }> = [];
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        for (const pole of this.cells.get(`${cy + dy}:${cx + dx}`) ?? []) {
          if (!accept(pole) || !located(pole)) continue;
          const metres = distanceMetres({ latitude: lat, longitude: lng }, pole);
          if (metres <= this.metres) hits.push({ pole, metres });
        }
      }
    }
    return hits;
  }
}

export interface LinkPoint {
  /** End-of-line pole. */
  from: AreaPole;
  /** Nearest pole of another Pencawang. */
  to: AreaPole;
  metres: number;
}

export interface LinkPair {
  key: string;
  fromSubstationId: string;
  toSubstationId: string;
  points: LinkPoint[];
  nearest: number;
  /** A tie is already recorded between these two Pencawang. */
  tieExists: boolean;
}

/**
 * Possible link points: feeder END poles (no pole fed from them) with a pole of
 * ANOTHER Pencawang within `metres`. Grouped per Pencawang pair, nearest first.
 * These are where two areas' LV lines run close enough that a NOP / link could
 * carry load from one to the other.
 */
export function findLinkPairs(data: AreaNetwork, metres: number): LinkPair[] {
  const hasChild = new Set(data.edges.radial.map((edge) => edge.from));
  const grid = new PoleGrid(data.poles, metres);
  const tiedPairs = tiePencawangPairs(data);
  const pairs = new Map<string, LinkPair>();

  for (const pole of data.poles) {
    if (hasChild.has(pole.id) || !located(pole)) continue;
    const hits = grid.near(pole.latitude, pole.longitude, (other) => other.substationId !== pole.substationId);
    if (hits.length === 0) continue;
    hits.sort((a, b) => a.metres - b.metres);
    const nearest = hits[0];
    const [a, b] = [pole.substationId, nearest.pole.substationId].sort();
    const key = `${a}|${b}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = {
        key,
        fromSubstationId: a,
        toSubstationId: b,
        points: [],
        nearest: Infinity,
        tieExists: tiedPairs.has(key),
      };
      pairs.set(key, pair);
    }
    pair.points.push({ from: pole, to: nearest.pole, metres: nearest.metres });
    pair.nearest = Math.min(pair.nearest, nearest.metres);
  }

  for (const pair of pairs.values()) {
    pair.points.sort((x, y) => x.metres - y.metres);
  }
  return [...pairs.values()].sort((x, y) => x.nearest - y.nearest);
}

function tiePencawangPairs(data: AreaNetwork) {
  const substationOf = new Map<string, string>();
  for (const pole of data.poles) substationOf.set(pole.id, pole.substationId);
  for (const pole of data.externalPoles) {
    if (pole.substation) substationOf.set(pole.id, pole.substation.id);
  }
  const pairs = new Set<string>();
  for (const tie of data.edges.tie) {
    const a = substationOf.get(tie.from);
    const b = substationOf.get(tie.to);
    if (a && b && a !== b) pairs.add([a, b].sort().join("|"));
  }
  return pairs;
}

export type AreaIsolation =
  | { kind: "pencawang"; substationId: string }
  | { kind: "feeder"; substationId: string; feederCode: string };

/**
 * De-energized poles for an isolation, the same rule as the API's feeder
 * isolation: opening a feeder drops the poles fed ONLY by it (a pole shared
 * with another live feeder stays up); taking a whole Pencawang out drops all
 * of its poles.
 */
export function isolatedPoleIds(data: AreaNetwork, isolation: AreaIsolation) {
  const dead = new Set<string>();
  for (const pole of data.poles) {
    if (pole.substationId !== isolation.substationId) continue;
    if (isolation.kind === "pencawang") {
      dead.add(pole.id);
    } else if (pole.feeders.length > 0 && pole.feeders.every((code) => code === isolation.feederCode)) {
      dead.add(pole.id);
    }
  }
  return dead;
}

export interface RerouteOption {
  key: string;
  /** The live side: a pole of another Pencawang (or another feeder). */
  substationId: string;
  feeder: string;
  points: Array<{ dead: AreaPole; live: AreaPole; metres: number }>;
  nearest: number;
}

/**
 * Where the dead section could be re-fed from WITHOUT a recorded tie: for each
 * dead pole, the nearest LIVE pole of a different Pencawang within `metres`,
 * grouped by that live Pencawang + feeder. (Recorded NOP ties are listed
 * separately as back-feed options.)
 */
export function findRerouteOptions(
  data: AreaNetwork,
  deadIds: Set<string>,
  isolation: AreaIsolation,
  metres: number,
): RerouteOption[] {
  const grid = new PoleGrid(data.poles, metres);
  const options = new Map<string, RerouteOption>();
  for (const pole of data.poles) {
    if (!deadIds.has(pole.id) || !located(pole)) continue;
    const hits = grid.near(
      pole.latitude,
      pole.longitude,
      (other) => !deadIds.has(other.id) && other.substationId !== isolation.substationId,
    );
    if (hits.length === 0) continue;
    hits.sort((a, b) => a.metres - b.metres);
    const best = hits[0];
    const feeder = best.pole.feeders[0] ?? "?";
    const key = `${best.pole.substationId}|${feeder}`;
    let option = options.get(key);
    if (!option) {
      option = { key, substationId: best.pole.substationId, feeder, points: [], nearest: Infinity };
      options.set(key, option);
    }
    option.points.push({ dead: pole, live: best.pole, metres: best.metres });
    option.nearest = Math.min(option.nearest, best.metres);
  }
  for (const option of options.values()) option.points.sort((x, y) => x.metres - y.metres);
  return [...options.values()].sort((x, y) => y.points.length - x.points.length || x.nearest - y.nearest);
}

export function formatMetres(metres: number) {
  return metres >= 1000 ? `${(metres / 1000).toFixed(2)} km` : `${Math.round(metres)} m`;
}
