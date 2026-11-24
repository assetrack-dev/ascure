import { apiRequest } from "@/lib/api";

export interface NetworkPole {
  id: string;
  noTiangRondaan: string;
  noTiangLama: string | null;
  latitude: number | null;
  longitude: number | null;
  fedFromAssetId: string | null;
  feeders: string[];
}

export interface RadialEdge {
  from: string;
  to: string;
  /** Feeder code this span belongs to — colours the edge; multi-feeder runs
   *  between the same pair appear as parallel, per-feeder lines. */
  feeder?: string;
  /** The parent is not this pole's immediate grammar parent: the poles in
   *  between were never recorded on this line, so the line is a stand-in,
   *  not a surveyed span. */
  inferred?: boolean;
  /** How many expected pole numbers are missing between the two ends. */
  missingCount?: number;
  /** The first few missing numbers, nearest the child first. */
  missing?: string[];
}

/** Straight-line distance in metres between two GPS points (haversine). */
export function distanceMetres(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** An LV span longer than this is worth a look (typical spans are 30-60 m). */
export const LONG_SPAN_METRES = 150;

export interface TieEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  switchState: string;
}

export interface SubstationNetwork {
  substation: { id: string; code: string; name: string };
  feeders: { id: string; code: string; name: string | null }[];
  poles: NetworkPole[];
  edges: { radial: RadialEdge[]; tie: TieEdge[] };
}

export interface IsolatedPole {
  id: string;
  noTiangRondaan: string;
  noTiangLama: string | null;
}

export interface BackfeedOption {
  tieEdgeId: string;
  kind: string;
  switchState: string;
  deEnergizedPole: IsolatedPole;
  sourcePole: IsolatedPole;
}

export interface FeederIsolation {
  feeder: { id: string; code: string; name: string | null };
  deEnergizedCount: number;
  deEnergized: IsolatedPole[];
  backfeed: BackfeedOption[];
}

export function fetchSubstationNetwork(token: string, substationId: string) {
  return apiRequest<SubstationNetwork>(
    `/network/substations/${encodeURIComponent(substationId)}`,
    { token },
  );
}

/** Per-pole attributes for the route drawing: the latest submitted
 *  inspection's checklist values, classified to canonical drawing keys
 *  (cable classes, jumlah_umbang, jumlah_blackbox, jumlah_service). */
export interface RouteDrawingPoleData {
  items: Record<string, string | number | boolean | unknown>;
}

export interface RouteDrawing extends SubstationNetwork {
  drawing: Record<string, RouteDrawingPoleData>;
}

export function fetchRouteDrawing(token: string, substationId: string) {
  return apiRequest<RouteDrawing>(
    `/network/substations/${encodeURIComponent(substationId)}/route-drawing`,
    { token },
  );
}

export function fetchFeederIsolation(token: string, feederId: string) {
  return apiRequest<FeederIsolation>(
    `/network/feeders/${encodeURIComponent(feederId)}/isolation`,
    { token },
  );
}

export function createTieEdge(
  token: string,
  body: { fromAssetId: string; toAssetId: string },
) {
  return apiRequest<{ id: string; switchState: string }>("/network/tie-edges", {
    method: "POST",
    token,
    body: JSON.stringify(body),
  });
}

export function setTieEdgeState(token: string, id: string, switchState: "OPEN" | "CLOSED") {
  return apiRequest<{ id: string; switchState: string }>(
    `/network/tie-edges/${encodeURIComponent(id)}/state`,
    { method: "PATCH", token, body: JSON.stringify({ switchState }) },
  );
}

// ── Area view: many Pencawang on one map (owner ask 2026-11-24) ─────────────

export interface NetworkAreaSubstation {
  id: string;
  code: string;
  name: string;
  /** Poles in this Pencawang's graph. */
  poleCount: number;
}

export interface NetworkAreas {
  /** Most Pencawang one area request may load. */
  maxSubstations: number;
  mainheads: Array<{
    id: string;
    code: string | null;
    name: string;
    substations: NetworkAreaSubstation[];
  }>;
  /** Pencawang with a graph but no Mainhead. */
  unassigned: NetworkAreaSubstation[];
}

export interface AreaPole extends NetworkPole {
  substationId: string;
}

export interface AreaTieEdge extends TieEdge {
  /** The two ends sit in different Pencawang. */
  crossPencawang: boolean;
}

export interface AreaNetwork {
  substations: Array<{
    id: string;
    code: string;
    name: string;
    mainhead: { id: string; name: string } | null;
  }>;
  feeders: Array<{ id: string; code: string; name: string | null; substationId: string }>;
  poles: AreaPole[];
  /** Far ends of ties that leave the loaded area. */
  externalPoles: Array<{
    id: string;
    noTiangRondaan: string;
    latitude: number | null;
    longitude: number | null;
    substation: { id: string; code: string; name: string } | null;
  }>;
  edges: { radial: RadialEdge[]; tie: AreaTieEdge[] };
}

export function fetchNetworkAreas(token: string) {
  return apiRequest<NetworkAreas>("/network/areas", { token });
}

/** A whole Mainhead travels as one id (plus hand-picked additions/removals),
 *  so a 200-Pencawang area never builds an over-long URL. */
export function fetchAreaNetwork(
  token: string,
  selection: { mainheadId: string | null; substationIds: string[]; excludeIds: string[] },
) {
  const params = new URLSearchParams();
  if (selection.mainheadId) params.set("mainheadId", selection.mainheadId);
  if (selection.substationIds.length) params.set("substationIds", selection.substationIds.join(","));
  if (selection.excludeIds.length) params.set("excludeIds", selection.excludeIds.join(","));
  return apiRequest<AreaNetwork>(`/network/area?${params.toString()}`, { token });
}
