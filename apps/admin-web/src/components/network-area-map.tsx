"use client";

import { useEffect, useMemo, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { AreaNetwork, AreaPole } from "@/lib/network";
import { located, type LatLng } from "@/lib/network-area";

export interface AreaHighlight {
  from: LatLng;
  to: LatLng;
  color: string;
  label?: string;
}

interface NetworkAreaMapProps {
  data: AreaNetwork;
  colorOfPole: (pole: AreaPole) => string;
  colorOfEdge: (pole: AreaPole, feeder: string | undefined) => string;
  deadIds: Set<string>;
  /** Link-point / reroute candidates drawn as thick dashed connectors. */
  highlights: AreaHighlight[];
  /** Bounds to fly to; a new object re-triggers the move. */
  focus: { bounds: LatLng[] } | null;
  labelOf: (substationId: string) => string;
}

/** Pole numbers only from this zoom, and only for poles in view — a whole
 *  Mainhead holds tens of thousands of poles. */
const LABELS_FROM_ZOOM = 17;
const MAX_LABELS = 600;

/**
 * Leaflet map for the Network page's AREA view: many Pencawang at once on a
 * canvas renderer. Spans are merged into one polyline per colour (thousands of
 * separate layers would crawl), poles are canvas circles, ties are dashed, and
 * the view fits the area only when a new area loads.
 */
export default function NetworkAreaMap({
  data,
  colorOfPole,
  colorOfEdge,
  deadIds,
  highlights,
  focus,
  labelOf,
}: NetworkAreaMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const graphLayerRef = useRef<L.LayerGroup | null>(null);
  const highlightLayerRef = useRef<L.LayerGroup | null>(null);
  const labelLayerRef = useRef<L.LayerGroup | null>(null);
  const rendererRef = useRef<L.Canvas | null>(null);

  const poles = useMemo(() => data.poles.filter(located) as AreaPole[], [data]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;
    const renderer = L.canvas({ padding: 0.5 });
    const map = L.map(container, { preferCanvas: true, renderer, zoomControl: true });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
    }).addTo(map);
    rendererRef.current = renderer;
    graphLayerRef.current = L.layerGroup().addTo(map);
    highlightLayerRef.current = L.layerGroup().addTo(map);
    labelLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;
    map.setView([4.2, 102.2], 7);
    const timer = setTimeout(() => map.invalidateSize(), 0);
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(container);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Fit to the area when a new area loads.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || poles.length === 0) return;
    map.fitBounds(
      L.latLngBounds(poles.map((pole) => [pole.latitude as number, pole.longitude as number])),
      { padding: [30, 30], maxZoom: 17 },
    );
  }, [poles]);

  // The graph: spans merged per colour, ties, poles.
  useEffect(() => {
    const layer = graphLayerRef.current;
    const renderer = rendererRef.current;
    if (!layer || !renderer) return;
    layer.clearLayers();
    const byId = new Map<string, { latitude: number; longitude: number; pole?: AreaPole }>();
    for (const pole of poles) byId.set(pole.id, { latitude: pole.latitude as number, longitude: pole.longitude as number, pole });
    for (const ext of data.externalPoles) {
      if (located(ext)) byId.set(ext.id, { latitude: ext.latitude, longitude: ext.longitude });
    }

    const solid = new Map<string, LatLng[][]>();
    const dashed = new Map<string, LatLng[][]>();
    for (const edge of data.edges.radial) {
      const a = byId.get(edge.from);
      const b = byId.get(edge.to);
      if (!a || !b || !b.pole) continue;
      const color = deadIds.has(edge.to) ? "#DC2626" : colorOfEdge(b.pole, edge.feeder);
      const target = edge.inferred ? dashed : solid;
      const list = target.get(color) ?? [];
      list.push([
        [a.latitude, a.longitude],
        [b.latitude, b.longitude],
      ]);
      target.set(color, list);
    }
    for (const [color, segments] of solid) {
      L.polyline(segments, { color, weight: 2.5, opacity: 0.9, renderer, interactive: false }).addTo(layer);
    }
    for (const [color, segments] of dashed) {
      L.polyline(segments, { color, weight: 1.5, opacity: 0.6, dashArray: "4 6", renderer, interactive: false }).addTo(layer);
    }

    for (const tie of data.edges.tie) {
      const a = byId.get(tie.from);
      const b = byId.get(tie.to);
      if (!a || !b) continue;
      L.polyline(
        [
          [a.latitude, a.longitude],
          [b.latitude, b.longitude],
        ],
        {
          color: tie.switchState === "CLOSED" ? "#16A34A" : "#F59E0B",
          weight: 4,
          opacity: 0.95,
          dashArray: "8 6",
          renderer,
        },
      )
        .bindTooltip(
          `NOP tie (${tie.switchState === "CLOSED" ? "closed" : "open"})${tie.crossPencawang ? " · between Pencawang" : ""}`,
          { sticky: true },
        )
        .addTo(layer);
    }

    for (const pole of poles) {
      const dead = deadIds.has(pole.id);
      L.circleMarker([pole.latitude as number, pole.longitude as number], {
        renderer,
        radius: dead ? 5 : 4,
        fillColor: dead ? "#DC2626" : colorOfPole(pole),
        fillOpacity: 1,
        color: "#ffffff",
        weight: 1,
      })
        .bindPopup(
          `<strong>${pole.noTiangRondaan}</strong><br/>${labelOf(pole.substationId)}${
            pole.feeders.length ? `<br/>Feeder ${pole.feeders.join(", ")}` : ""
          }${dead ? '<br/><span style="color:#DC2626">De-energized</span>' : ""}<br/><a href="/assets/${pole.id}">Open pole</a>`,
        )
        .addTo(layer);
    }
    for (const ext of data.externalPoles) {
      if (!located(ext)) continue;
      L.circleMarker([ext.latitude, ext.longitude], {
        renderer,
        radius: 5,
        fillColor: "#ffffff",
        fillOpacity: 1,
        color: "#475569",
        weight: 2,
      })
        .bindPopup(
          `<strong>${ext.noTiangRondaan}</strong><br/>${ext.substation?.name ?? "Another Pencawang"} (not loaded)`,
        )
        .addTo(layer);
    }
  }, [data, poles, deadIds, colorOfPole, colorOfEdge, labelOf]);

  // Candidates on top.
  useEffect(() => {
    const layer = highlightLayerRef.current;
    if (!layer) return;
    layer.clearLayers();
    for (const item of highlights) {
      const line = L.polyline([item.from, item.to], {
        color: item.color,
        weight: 6,
        opacity: 0.9,
        dashArray: "2 8",
        lineCap: "round",
      });
      if (item.label) line.bindTooltip(item.label, { sticky: true });
      line.addTo(layer);
    }
  }, [highlights]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focus || focus.bounds.length === 0) return;
    map.fitBounds(L.latLngBounds(focus.bounds), { padding: [90, 90], maxZoom: 19 });
  }, [focus]);

  // Pole numbers for the poles in view once zoomed in.
  useEffect(() => {
    const map = mapRef.current;
    const layer = labelLayerRef.current;
    if (!map || !layer) return;
    const update = () => {
      layer.clearLayers();
      if (map.getZoom() < LABELS_FROM_ZOOM) return;
      const bounds = map.getBounds();
      let count = 0;
      for (const pole of poles) {
        if (count >= MAX_LABELS) break;
        const at = L.latLng(pole.latitude as number, pole.longitude as number);
        if (!bounds.contains(at)) continue;
        L.tooltip({
          permanent: true,
          direction: "right",
          offset: [6, 0],
          className: `ascure-area-label${deadIds.has(pole.id) ? " ascure-area-label--dead" : ""}`,
        })
          .setLatLng(at)
          .setContent(pole.noTiangRondaan)
          .addTo(layer);
        count += 1;
      }
    };
    update();
    map.on("moveend", update);
    return () => {
      map.off("moveend", update);
    };
  }, [poles, deadIds]);

  return (
    <div className="flex h-full min-h-[420px] flex-col p-2">
      <style>{`
        .ascure-area-label {
          background: transparent; border: none; box-shadow: none; padding: 0;
          color: #0F172A; font-size: 11px; font-weight: 600; white-space: nowrap;
          text-shadow: 0 0 2px #fff, 0 0 2px #fff, 0 0 3px #fff;
        }
        .ascure-area-label::before { display: none; }
        .ascure-area-label--dead { color: #DC2626; }
      `}</style>
      <div ref={containerRef} className="min-h-0 flex-1" style={{ borderRadius: 10 }} />
      <p className="mt-1.5 shrink-0 px-1 text-xs text-[var(--muted)]">
        {poles.length} of {data.poles.length} poles located · zoom in for pole numbers · dashed
        orange = open NOP tie, green = closed · white ring = pole in a Pencawang not loaded
      </p>
    </div>
  );
}
