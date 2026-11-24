"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Map as MapIcon } from "lucide-react";
import { Card, CardHead } from "@/components/ui";
import {
  POLE_STATE_COLOR,
  POLE_STATE_LABEL,
  type VisitMapPole,
  type VisitMapSpan,
  type VisitPoleState,
} from "@/components/site-visit-poles-map";
import { fetchSubstationNetwork } from "@/lib/network";
import type { SiteVisitAssetLink, SiteVisitInspection } from "@/types/site-visits";

const SiteVisitPolesMap = dynamic(() => import("@/components/site-visit-poles-map"), {
  ssr: false,
  loading: () => <div className="h-full w-full animate-pulse bg-[var(--panel-muted)]" />,
});

const GOOGLE_MAPS_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ?? "";

const STATE_ORDER: VisitPoleState[] = ["DEFECT", "SENT_BACK", "DRAFT", "INSPECTED", "NOT_INSPECTED"];

function hasFix(lat: number | null | undefined, lng: number | null | undefined) {
  return lat != null && lng != null && !(lat === 0 && lng === 0);
}

function poleState(inspection: SiteVisitInspection | null | undefined): VisitPoleState {
  if (!inspection) return "NOT_INSPECTED";
  if (inspection.reinspectionReason) return "SENT_BACK";
  if (inspection.completionStatus === "SUBMITTED") {
    return inspection.defectCount > 0 ? "DEFECT" : "INSPECTED";
  }
  return "DRAFT";
}

/**
 * "Map" card on a SAVR visit page (owner 2026-11-24): the visit's poles on
 * satellite imagery, coloured by inspection state, with the Pencawang's
 * persisted network spans between them and pegman for Street View. The spans
 * come from the network graph and are optional — the poles still show if that
 * call fails.
 */
export function SiteVisitMapCard({
  token,
  substationId,
  rows,
  inspectionByAssetId,
  warningsByAssetId,
}: {
  token: string | null;
  substationId: string | null;
  rows: SiteVisitAssetLink[];
  inspectionByAssetId: Map<string, SiteVisitInspection>;
  warningsByAssetId: Map<string, { label: string }[]>;
}) {
  const [spans, setSpans] = useState<VisitMapSpan[]>([]);
  const [mapError, setMapError] = useState(false);
  const onMapError = useCallback(() => setMapError(true), []);

  useEffect(() => {
    if (!token || !substationId) {
      return;
    }
    let cancelled = false;
    fetchSubstationNetwork(token, substationId)
      .then((network) => {
        if (!cancelled) {
          setSpans(network.edges.radial.map((edge) => ({ from: edge.from, to: edge.to })));
        }
      })
      .catch(() => {
        // Spans are a nice-to-have on this card; poles render without them.
      });
    return () => {
      cancelled = true;
    };
  }, [token, substationId]);

  const poles = useMemo<VisitMapPole[]>(
    () =>
      rows.flatMap((link) => {
        const { latitude, longitude } = link.asset;
        if (!hasFix(latitude, longitude)) return [];
        return [
          {
            assetId: link.assetId,
            label: link.asset.assetCode,
            latitude: latitude as number,
            longitude: longitude as number,
            state: poleState(inspectionByAssetId.get(link.assetId)),
            warnings: (warningsByAssetId.get(link.assetId) ?? []).map((warning) => warning.label),
          },
        ];
      }),
    [rows, inspectionByAssetId, warningsByAssetId],
  );

  // Only spans whose both ends are this visit's poles.
  const visitSpans = useMemo(() => {
    const ids = new Set(poles.map((pole) => pole.assetId));
    return spans.filter((span) => ids.has(span.from) && ids.has(span.to));
  }, [spans, poles]);

  const counts = useMemo(() => {
    const byState = new Map<VisitPoleState, number>();
    for (const pole of poles) byState.set(pole.state, (byState.get(pole.state) ?? 0) + 1);
    return byState;
  }, [poles]);
  const warned = poles.filter((pole) => pole.warnings.length > 0).length;

  if (!GOOGLE_MAPS_API_KEY || mapError || rows.length === 0) {
    return null;
  }

  return (
    <Card>
      <CardHead
        title={
          <span className="inline-flex items-center gap-2">
            <MapIcon size={16} className="text-[var(--brand)]" />
            Map
          </span>
        }
        hint="This visit's poles by captured GPS · drag the pegman onto the map for Street View"
      />
      {poles.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--muted)]">None of this visit&apos;s poles has a GPS fix yet.</p>
      ) : (
        <div className="mt-4 overflow-hidden rounded-[var(--radius-control)] border border-[var(--line)]">
          <div className="h-[460px] w-full">
            <SiteVisitPolesMap
              apiKey={GOOGLE_MAPS_API_KEY}
              onLoadError={onMapError}
              poles={poles}
              spans={visitSpans}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--line)] bg-[var(--panel-muted)] px-3 py-2 text-[12px] text-[var(--muted)]">
            {STATE_ORDER.filter((state) => (counts.get(state) ?? 0) > 0).map((state) => (
              <span key={state} className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full border border-slate-700"
                  style={{ background: POLE_STATE_COLOR[state] }}
                />
                {POLE_STATE_LABEL[state]} {counts.get(state)}
              </span>
            ))}
            {warned > 0 ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-amber-500" />
                Data check {warned}
              </span>
            ) : null}
            <span className="ml-auto">
              {poles.length} of {rows.length} poles located
            </span>
          </div>
        </div>
      )}
    </Card>
  );
}
