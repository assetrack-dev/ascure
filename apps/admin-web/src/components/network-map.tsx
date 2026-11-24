"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  distanceMetres,
  LONG_SPAN_METRES,
  type RadialEdge,
  type SubstationNetwork,
} from "@/lib/network";

interface NetworkMapProps {
  network: SubstationNetwork;
  deEnergizedIds: Set<string>;
  backfeedEdgeIds: Set<string>;
  colorForFeeder: (code: string) => string;
  /** A span picked in the side panel — the map zooms to it and highlights it. */
  focusEdge?: Pick<RadialEdge, "from" | "to"> | null;
}

/** Pole numbers are permanent labels only from this zoom in; further out
 *  they collide into an unreadable smear (owner report 2026-11-24). */
const LABELS_FROM_ZOOM = 17;

function edgeKey(edge: Pick<RadialEdge, "from" | "to">) {
  return `${edge.from}->${edge.to}`;
}

/**
 * GPS map mode — a real slippy map: poles plotted at their captured coordinates
 * over an OpenStreetMap street basemap, with the radial spans and NOP ties drawn
 * between them. Driven imperatively with plain Leaflet (no react-leaflet) inside
 * a component the parent loads `ssr: false`, so there is no SSR/peer-version
 * coupling to fight. Reuses the isolation overlay (red = de-energized, amber =
 * back-feed tie).
 *
 * Spans are coloured by feeder. A span whose parent skips unrecorded pole
 * numbers (`inferred`) is a stand-in, not a surveyed cable, so it is drawn
 * thin and dashed; a span over LONG_SPAN_METRES gets a heavier orange casing.
 * The view fits the poles only when the Pencawang changes — isolating a feeder
 * or picking a span no longer throws away the user's zoom.
 */
export default function NetworkMap({
  network,
  deEnergizedIds,
  backfeedEdgeIds,
  colorForFeeder,
  focusEdge = null,
}: NetworkMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const overlayRef = useRef<L.LayerGroup | null>(null);
  const linesRef = useRef(new Map<string, L.Polyline>());
  const [zoom, setZoom] = useState(0);
  const colorRef = useRef(colorForFeeder);
  colorRef.current = colorForFeeder;

  const located = useMemo(
    () => network.poles.filter((pole) => pole.latitude != null && pole.longitude != null),
    [network],
  );
  const locatedCount = located.length;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) {
      return;
    }
    const map = L.map(container, {
      zoomControl: true,
      attributionControl: true,
      scrollWheelZoom: true,
    });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(map);
    overlayRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;
    map.on("zoomend", () => setZoom(map.getZoom()));
    const timer = setTimeout(() => map.invalidateSize(), 0);
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(container);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      map.remove();
      mapRef.current = null;
      overlayRef.current = null;
    };
  }, []);

  // Fit to the Pencawang's poles when the network (Pencawang) changes only.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || located.length === 0) {
      return;
    }
    const bounds = L.latLngBounds(
      located.map((pole) => [pole.latitude as number, pole.longitude as number]),
    );
    map.fitBounds(bounds, { padding: [44, 44], maxZoom: 18 });
    setZoom(map.getZoom());
  }, [located]);

  useEffect(() => {
    const map = mapRef.current;
    const overlay = overlayRef.current;
    if (!map || !overlay) {
      return;
    }
    overlay.clearLayers();
    linesRef.current.clear();

    const poleById = new Map(located.map((pole) => [pole.id, pole]));
    const posById = new Map<string, [number, number]>(
      located.map((pole) => [pole.id, [pole.latitude as number, pole.longitude as number]]),
    );
    const labelById = new Map(network.poles.map((pole) => [pole.id, pole.noTiangRondaan]));

    for (const edge of network.edges.radial) {
      const a = posById.get(edge.from);
      const b = posById.get(edge.to);
      if (!a || !b) continue;
      const fromPole = poleById.get(edge.from);
      const toPole = poleById.get(edge.to);
      const metres =
        fromPole && toPole
          ? distanceMetres(
              { latitude: fromPole.latitude as number, longitude: fromPole.longitude as number },
              { latitude: toPole.latitude as number, longitude: toPole.longitude as number },
            )
          : null;
      const color = edge.feeder ? colorRef.current(edge.feeder) : "#64748B";
      const long = !edge.inferred && metres != null && metres > LONG_SPAN_METRES;
      const tip =
        `${labelById.get(edge.from) ?? "?"} → ${labelById.get(edge.to) ?? "?"}` +
        (metres != null ? ` · ${Math.round(metres)} m` : "") +
        (edge.inferred
          ? `<br/><span style="color:#B45309">${edge.missingCount ?? "?"} pole number(s) not recorded in between — not a surveyed span</span>`
          : long
            ? `<br/><span style="color:#C2410C">Long span — check GPS or numbering</span>`
            : "");
      if (long) {
        L.polyline([a, b], { color: "#F97316", weight: 7, opacity: 0.45 }).addTo(overlay);
      }
      const line = L.polyline([a, b], {
        color,
        weight: edge.inferred ? 2 : 3,
        opacity: edge.inferred ? 0.7 : 0.95,
        dashArray: edge.inferred ? "4 7" : undefined,
      })
        .bindTooltip(tip, { sticky: true })
        .addTo(overlay);
      linesRef.current.set(edgeKey(edge), line);
    }

    for (const edge of network.edges.tie) {
      const a = posById.get(edge.from);
      const b = posById.get(edge.to);
      if (!a || !b) continue;
      const lit = backfeedEdgeIds.has(edge.id);
      L.polyline([a, b], {
        color: lit ? "#F59E0B" : "#94A3B8",
        weight: lit ? 4 : 2.5,
        opacity: lit ? 1 : 0.8,
        dashArray: "6 6",
      }).addTo(overlay);
    }

    for (const pole of located) {
      const pos = posById.get(pole.id);
      if (!pos) continue;
      const dead = deEnergizedIds.has(pole.id);
      const color = dead ? "#DC2626" : colorRef.current(pole.feeders[0] ?? "");
      L.circleMarker(pos, {
        radius: 7,
        fillColor: color,
        fillOpacity: 1,
        color: "#ffffff",
        weight: 2,
      })
        .bindTooltip(pole.noTiangRondaan, {
          permanent: true,
          direction: "right",
          offset: [9, 0],
          className: `ascure-pole-label${dead ? " ascure-pole-label--dead" : ""}`,
        })
        .bindPopup(
          `<strong>${pole.noTiangRondaan}</strong>${
            pole.noTiangLama ? ` &middot; ${pole.noTiangLama}` : ""
          }${dead ? "<br/><span style=\"color:#DC2626\">De-energized</span>" : ""}`,
        )
        .addTo(overlay);
    }
  }, [network, deEnergizedIds, backfeedEdgeIds, located]);

  // A span picked in the panel: zoom to it and flash it thicker.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusEdge) {
      return;
    }
    const line = linesRef.current.get(edgeKey(focusEdge));
    if (!line) {
      return;
    }
    map.fitBounds(line.getBounds(), { padding: [80, 80], maxZoom: 19 });
    const original = line.options.weight ?? 3;
    line.setStyle({ weight: original + 5 });
    line.openTooltip(line.getCenter());
    const timer = setTimeout(() => line.setStyle({ weight: original }), 2500);
    return () => clearTimeout(timer);
  }, [focusEdge]);

  if (locatedCount === 0) {
    return (
      <p className="p-6 text-sm text-[var(--muted)]">
        No poles have GPS coordinates for this Pencawang.
      </p>
    );
  }

  const labelsHidden = zoom < LABELS_FROM_ZOOM;

  return (
    <div className="flex h-full min-h-[420px] flex-col p-2">
      <style>{`
        .ascure-pole-label {
          background: transparent;
          border: none;
          box-shadow: none;
          padding: 0;
          color: #0F172A;
          font-weight: 500;
          font-size: 12px;
          white-space: nowrap;
          text-shadow: 0 0 2px #fff, 0 0 2px #fff, 0 0 3px #fff;
        }
        .ascure-pole-label::before { display: none; }
        .ascure-pole-label--dead { color: #DC2626; font-weight: 700; }
        .ascure-net-map--labels-hidden .ascure-pole-label { display: none; }
      `}</style>
      <div
        ref={containerRef}
        className={`min-h-0 flex-1 ${labelsHidden ? "ascure-net-map--labels-hidden" : ""}`}
        style={{ borderRadius: 10 }}
        role="img"
        aria-label={`GPS map for ${network.substation.code}`}
      />
      <p className="mt-1.5 shrink-0 px-1 text-xs text-[var(--muted)]">
        {locatedCount} of {network.poles.length} poles located by GPS
        {labelsHidden ? " · zoom in to see pole numbers" : ""} · dashed = pole numbers missing
        in between (not a surveyed span) · orange casing = span over {LONG_SPAN_METRES} m
      </p>
    </div>
  );
}
