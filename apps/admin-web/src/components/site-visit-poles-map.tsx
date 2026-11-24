"use client";

import { useEffect, useRef, useState } from "react";
import { APIProvider, Map as GoogleMap, useMap } from "@vis.gl/react-google-maps";

declare global {
  interface Window {
    gm_authFailure?: () => void;
  }
}

/**
 * Satellite map of ONE SAVR visit's poles for the visit page's "Map" card
 * (owner 2026-11-24, the SAVR twin of the SAVT "Route spans" map): each pole
 * coloured by its inspection state, the persisted network spans between them,
 * pole numbers from street zoom, and pegman for Street View. Click a pole for
 * its number + a link to the pole page.
 */

export type VisitPoleState = "DEFECT" | "INSPECTED" | "SENT_BACK" | "DRAFT" | "NOT_INSPECTED";

export interface VisitMapPole {
  assetId: string;
  label: string;
  latitude: number;
  longitude: number;
  state: VisitPoleState;
  /** Soft data-check labels (no cable data, …) — drawn as an amber ring. */
  warnings: string[];
}

export interface VisitMapSpan {
  from: string;
  to: string;
}

export const POLE_STATE_COLOR: Record<VisitPoleState, string> = {
  DEFECT: "#ef4444",
  INSPECTED: "#22c55e",
  SENT_BACK: "#f59e0b",
  DRAFT: "#38bdf8",
  NOT_INSPECTED: "#e2e8f0",
};

export const POLE_STATE_LABEL: Record<VisitPoleState, string> = {
  DEFECT: "Defect",
  INSPECTED: "Inspected",
  SENT_BACK: "Sent back",
  DRAFT: "In progress",
  NOT_INSPECTED: "Not inspected",
};

/** Pole numbers show from this zoom in (a 300-pole Pencawang stays readable). */
const LABELS_FROM_ZOOM = 18;
const WARNING_RING = "#f59e0b";

interface PolesMapProps {
  poles: VisitMapPole[];
  spans: VisitMapSpan[];
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (char) =>
    char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : char === '"' ? "&quot;" : "&#39;",
  );
}

const labelCache = new Map<string, google.maps.Icon>();
function labelIcon(text: string): google.maps.Icon {
  const cached = labelCache.get(text);
  if (cached) return cached;
  const fontSize = 11;
  const width = Math.round(text.length * fontSize * 0.62 + 12);
  const height = fontSize + 9;
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'>` +
    `<rect x='0.5' y='0.5' width='${width - 1}' height='${height - 1}' rx='${height / 2 - 1}' fill='#0f172a' fill-opacity='0.82'/>` +
    `<text x='50%' y='50%' dy='0.35em' text-anchor='middle' font-family='Arial, sans-serif' font-size='${fontSize}' font-weight='700' fill='#ffffff'>${escapeHtml(text)}</text>` +
    `</svg>`;
  const icon: google.maps.Icon = {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(width, height),
    // Sit just right of the pole dot.
    anchor: new google.maps.Point(-8, height / 2),
  };
  labelCache.set(text, icon);
  return icon;
}

function Layers({ poles, spans, fitAllSignal }: PolesMapProps & { fitAllSignal: number }) {
  const map = useMap();
  const [zoom, setZoom] = useState(0);
  const labelsRef = useRef<google.maps.Marker[]>([]);

  useEffect(() => {
    if (!map) return;
    const byId = new Map(poles.map((pole) => [pole.assetId, pole]));
    const bounds = new google.maps.LatLngBounds();
    const overlays: Array<google.maps.Marker | google.maps.Polyline> = [];
    const info = new google.maps.InfoWindow();

    for (const span of spans) {
      const from = byId.get(span.from);
      const to = byId.get(span.to);
      if (!from || !to) continue;
      overlays.push(
        new google.maps.Polyline({
          map,
          path: [
            { lat: from.latitude, lng: from.longitude },
            { lat: to.latitude, lng: to.longitude },
          ],
          strokeColor: "#f8fafc",
          strokeOpacity: 0.85,
          strokeWeight: 2,
          clickable: false,
          zIndex: 2,
        }),
      );
    }

    for (const pole of poles) {
      const position = { lat: pole.latitude, lng: pole.longitude };
      bounds.extend(position);
      const warned = pole.warnings.length > 0;
      const marker = new google.maps.Marker({
        map,
        position,
        title: pole.label,
        zIndex: pole.state === "DEFECT" ? 7 : 5,
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: warned ? 6 : 5,
          fillColor: POLE_STATE_COLOR[pole.state],
          fillOpacity: 1,
          strokeColor: warned ? WARNING_RING : "#0f172a",
          strokeWeight: warned ? 3 : 1.4,
        },
      });
      marker.addListener("click", () => {
        const warningLine = warned
          ? `<div style="color:#b45309;margin-top:2px">${pole.warnings.map(escapeHtml).join(" · ")}</div>`
          : "";
        info.setContent(
          `<div style="font:13px Arial,sans-serif;color:#0f172a;min-width:140px">` +
            `<div style="font-weight:700">${escapeHtml(pole.label)}</div>` +
            `<div style="color:#475569;margin-top:2px">${POLE_STATE_LABEL[pole.state]}</div>` +
            warningLine +
            `<a href="/assets/${encodeURIComponent(pole.assetId)}" style="display:inline-block;margin-top:6px;color:#2563eb;font-weight:600">Open pole</a>` +
            `</div>`,
        );
        info.open({ map, anchor: marker });
      });
      overlays.push(marker);

      labelsRef.current.push(
        new google.maps.Marker({
          position,
          icon: labelIcon(pole.label),
          clickable: false,
          zIndex: 4,
        }),
      );
    }

    if (!bounds.isEmpty()) {
      map.fitBounds(bounds, 40);
    }
    const zoomListener = map.addListener("zoom_changed", () => setZoom(map.getZoom() ?? 0));
    setZoom(map.getZoom() ?? 0);

    return () => {
      zoomListener.remove();
      info.close();
      for (const overlay of overlays) overlay.setMap(null);
      for (const label of labelsRef.current) label.setMap(null);
      labelsRef.current = [];
    };
  }, [map, poles, spans]);

  useEffect(() => {
    if (!map) return;
    const show = zoom >= LABELS_FROM_ZOOM;
    for (const label of labelsRef.current) {
      if (show && label.getMap() !== map) label.setMap(map);
      if (!show && label.getMap()) label.setMap(null);
    }
  }, [map, zoom, poles]);

  useEffect(() => {
    if (!map || fitAllSignal === 0) return;
    const bounds = new google.maps.LatLngBounds();
    for (const pole of poles) bounds.extend({ lat: pole.latitude, lng: pole.longitude });
    if (!bounds.isEmpty()) map.fitBounds(bounds, 40);
  }, [map, poles, fitAllSignal]);

  return null;
}

const HIDE_PLACES: google.maps.MapTypeStyle[] = [
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
];

export default function SiteVisitPolesMap({
  apiKey,
  onLoadError,
  ...rest
}: PolesMapProps & { apiKey: string; onLoadError?: () => void }) {
  const [mapType, setMapType] = useState<"hybrid" | "roadmap">("hybrid");
  const [fitAllSignal, setFitAllSignal] = useState(0);

  useEffect(() => {
    const prev = window.gm_authFailure;
    window.gm_authFailure = () => onLoadError?.();
    return () => {
      window.gm_authFailure = prev;
    };
  }, [onLoadError]);

  return (
    <div className="relative h-full w-full">
      <APIProvider apiKey={apiKey} onError={() => onLoadError?.()}>
        <GoogleMap
          defaultCenter={{ lat: 4.2105, lng: 101.9758 }}
          defaultZoom={7}
          mapTypeId={mapType}
          gestureHandling="cooperative"
          clickableIcons={false}
          disableDefaultUI
          zoomControl
          fullscreenControl
          // Pegman: drag onto a pole for Street View.
          streetViewControl
          styles={HIDE_PLACES}
          style={{ width: "100%", height: "100%" }}
        >
          <Layers {...rest} fitAllSignal={fitAllSignal} />
        </GoogleMap>
      </APIProvider>
      <div className="absolute left-3 top-3 flex gap-2">
        <button
          type="button"
          onClick={() => setMapType((current) => (current === "hybrid" ? "roadmap" : "hybrid"))}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
        >
          {mapType === "hybrid" ? "Map" : "Satellite"}
        </button>
        <button
          type="button"
          onClick={() => setFitAllSignal((count) => count + 1)}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
        >
          All poles
        </button>
      </div>
    </div>
  );
}
