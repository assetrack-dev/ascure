"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { ChevronDown, Link2, Plus, Search, X, Zap, ZapOff } from "lucide-react";
import {
  createTieEdge,
  fetchAreaNetwork,
  fetchNetworkAreas,
  setTieEdgeState,
  type AreaNetwork,
  type AreaPole,
  type NetworkAreas,
} from "@/lib/network";
import {
  feederColorIndex,
  findLinkPairs,
  findRerouteOptions,
  formatMetres,
  isolatedPoleIds,
  located,
  pencawangColor,
  type AreaIsolation,
  type LatLng,
} from "@/lib/network-area";
import type { AreaHighlight } from "@/components/network-area-map";

const NetworkAreaMap = dynamic(() => import("@/components/network-area-map"), {
  ssr: false,
  loading: () => <p className="p-6 text-sm text-[var(--muted)]">Loading map…</p>,
});

const DISTANCE_OPTIONS = [50, 100, 200, 300] as const;
/** Mainhead filter value for Pencawang that have no Mainhead. */
const UNASSIGNED = "__unassigned";
const cardClass =
  "rounded-xl border border-[var(--line)] bg-[var(--panel)] p-4 shadow-[var(--shadow-card)]";
const cardTitleClass = "text-xs font-semibold uppercase text-slate-500";
const selectClass =
  "h-9 w-full rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-900";
const rowButtonClass =
  "w-full rounded-md px-2 py-1.5 text-left text-sm text-slate-700 transition hover:bg-[var(--panel-muted)]";

function pointOf(pole: { latitude: number | null; longitude: number | null }): LatLng {
  return [pole.latitude as number, pole.longitude as number];
}

/**
 * AREA view of the Network page (owner ask 2026-11-24): a whole Mainhead and/or
 * hand-picked Pencawang on one map, so the office can check continuity between
 * Pencawang and plan where load could be rerouted during maintenance or a
 * facility upgrade:
 *  - recorded NOP ties between Pencawang (switchable),
 *  - possible link points (feeder ends close to another Pencawang),
 *  - isolate a feeder / a whole Pencawang → dead poles, back-feed through
 *    recorded ties, and nearby live poles of other Pencawang.
 */
export function NetworkAreaView({
  token,
  canMutate,
  onUnauthorized,
}: {
  token: string;
  canMutate: boolean;
  onUnauthorized: () => void;
}) {
  const [areas, setAreas] = useState<NetworkAreas | null>(null);
  // Mainhead FILTER for the Pencawang list; the selection itself is a set of
  // Pencawang ids and survives changing the filter (mix Mainheads if needed).
  const [mainheadFilter, setMainheadFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [data, setData] = useState<AreaNetwork | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [colorMode, setColorMode] = useState<"pencawang" | "feeder">("pencawang");
  const [linkMetres, setLinkMetres] = useState<number>(100);
  const [isolation, setIsolation] = useState<AreaIsolation | null>(null);
  const [isolateSubstation, setIsolateSubstation] = useState("");
  const [focus, setFocus] = useState<{ bounds: LatLng[] } | null>(null);
  const [activePair, setActivePair] = useState<string | null>(null);
  const [isMutating, setIsMutating] = useState(false);

  const handleError = useCallback(
    (caught: unknown, fallback: string) => {
      if (caught && typeof caught === "object" && "status" in caught && caught.status === 401) {
        onUnauthorized();
        return;
      }
      setError(caught instanceof Error && caught.message ? caught.message : fallback);
    },
    [onUnauthorized],
  );

  useEffect(() => {
    fetchNetworkAreas(token)
      .then(setAreas)
      .catch((caught) => handleError(caught, "Unable to load the Mainhead list."));
  }, [token, handleError]);

  const allSubstations = useMemo(() => {
    const rows = new Map<string, { id: string; code: string; name: string; poleCount: number; mainhead: string | null }>();
    for (const mainhead of areas?.mainheads ?? []) {
      for (const substation of mainhead.substations) {
        rows.set(substation.id, { ...substation, mainhead: mainhead.name });
      }
    }
    for (const substation of areas?.unassigned ?? []) {
      rows.set(substation.id, { ...substation, mainhead: null });
    }
    return rows;
  }, [areas]);

  const maxSubstations = areas?.maxSubstations ?? 250;
  const selectedIds = useMemo(() => new Set(selected), [selected]);

  /** Pencawang shown in the picker for the current Mainhead filter. */
  const filterOptions = useMemo(() => {
    if (!areas) return [];
    if (mainheadFilter === UNASSIGNED) return areas.unassigned;
    if (mainheadFilter) return areas.mainheads.find((row) => row.id === mainheadFilter)?.substations ?? [];
    return [...allSubstations.values()].sort((x, y) => x.name.localeCompare(y.name));
  }, [areas, mainheadFilter, allSubstations]);

  /**
   * The request for the current selection. A Mainhead whose Pencawang are
   * mostly selected travels as ONE id (+ the few left out / added from
   * elsewhere), so ticking a whole 200-Pencawang Mainhead never builds an
   * over-long URL.
   */
  const request = useMemo(() => {
    let best: { id: string; ids: Set<string> } | null = null;
    for (const mainhead of areas?.mainheads ?? []) {
      const ids = new Set(mainhead.substations.map((row) => row.id));
      const hit = selected.filter((id) => ids.has(id)).length;
      if (hit > ids.size / 2 && (!best || hit > [...best.ids].filter((id) => selectedIds.has(id)).length)) {
        best = { id: mainhead.id, ids };
      }
    }
    if (!best) {
      return { mainheadId: null, substationIds: [...selected].sort(), excludeIds: [] as string[] };
    }
    const base = best.ids;
    return {
      mainheadId: best.id,
      substationIds: selected.filter((id) => !base.has(id)).sort(),
      excludeIds: [...base].filter((id) => !selectedIds.has(id)).sort(),
    };
  }, [areas, selected, selectedIds]);
  const requestKey = JSON.stringify(request);

  // Load the area shortly after the selection settles (ticking ten Pencawang
  // in a row makes one request, not ten).
  useEffect(() => {
    if (selected.length === 0) {
      setData(null);
      setIsLoading(false);
      return;
    }
    if (selected.length > maxSubstations) {
      setError(`Up to ${maxSubstations} Pencawang at a time — untick some.`);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setError("");
    const timer = setTimeout(() => {
      fetchAreaNetwork(token, JSON.parse(requestKey))
        .then((next) => {
          if (cancelled) return;
          setData(next);
          setIsolation(null);
          setActivePair(null);
        })
        .catch((caught) => {
          if (!cancelled) handleError(caught, "Unable to load the area network.");
        })
        .finally(() => {
          if (!cancelled) setIsLoading(false);
        });
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token, requestKey, selected.length, maxSubstations, handleError]);

  const reload = useCallback(async () => {
    setData(await fetchAreaNetwork(token, JSON.parse(requestKey)));
  }, [token, requestKey]);

  // ── colours ──
  const substationIndex = useMemo(
    () => new Map((data?.substations ?? []).map((row, index) => [row.id, index])),
    [data],
  );
  const substationName = useCallback(
    (id: string) => {
      const row = data?.substations.find((item) => item.id === id) ?? allSubstations.get(id);
      return row ? row.name : "Pencawang";
    },
    [data, allSubstations],
  );
  const feederCodesBySubstation = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const feeder of data?.feeders ?? []) {
      const list = map.get(feeder.substationId) ?? [];
      list.push(feeder.code);
      map.set(feeder.substationId, list);
    }
    return map;
  }, [data]);
  const colorOfSubstation = useCallback(
    (id: string) => pencawangColor(substationIndex.get(id) ?? 0),
    [substationIndex],
  );
  const colorOfPole = useCallback(
    (pole: AreaPole) =>
      colorMode === "pencawang"
        ? colorOfSubstation(pole.substationId)
        : feederColorIndex(pole.feeders[0] ?? "", feederCodesBySubstation.get(pole.substationId) ?? []),
    [colorMode, colorOfSubstation, feederCodesBySubstation],
  );
  const colorOfEdge = useCallback(
    (pole: AreaPole, feeder: string | undefined) =>
      colorMode === "pencawang"
        ? colorOfSubstation(pole.substationId)
        : feederColorIndex(feeder ?? pole.feeders[0] ?? "", feederCodesBySubstation.get(pole.substationId) ?? []),
    [colorMode, colorOfSubstation, feederCodesBySubstation],
  );

  // ── analysis ──
  const poleById = useMemo(() => new Map((data?.poles ?? []).map((pole) => [pole.id, pole])), [data]);
  const polesBySubstation = useMemo(() => {
    const map = new Map<string, AreaPole[]>();
    for (const pole of data?.poles ?? []) {
      const list = map.get(pole.substationId) ?? [];
      list.push(pole);
      map.set(pole.substationId, list);
    }
    return map;
  }, [data]);
  const poleLabel = useCallback(
    (id: string) => {
      const pole = poleById.get(id);
      if (pole) return pole.noTiangRondaan;
      const ext = data?.externalPoles.find((item) => item.id === id);
      return ext ? `${ext.noTiangRondaan} (${ext.substation?.name ?? "outside"})` : "?";
    },
    [poleById, data],
  );
  const substationOfPole = useCallback(
    (id: string) =>
      poleById.get(id)?.substationId ??
      data?.externalPoles.find((item) => item.id === id)?.substation?.id ??
      null,
    [poleById, data],
  );
  const crossTies = useMemo(
    () => (data?.edges.tie ?? []).filter((tie) => tie.crossPencawang),
    [data],
  );
  // Pole pairs that already carry a tie (either direction).
  const tiedPoles = useMemo(() => {
    const set = new Set<string>();
    for (const tie of data?.edges.tie ?? []) {
      set.add(`${tie.from}|${tie.to}`);
      set.add(`${tie.to}|${tie.from}`);
    }
    return set;
  }, [data]);
  const linkPairs = useMemo(() => (data ? findLinkPairs(data, linkMetres) : []), [data, linkMetres]);
  const deadIds = useMemo(
    () => (data && isolation ? isolatedPoleIds(data, isolation) : new Set<string>()),
    [data, isolation],
  );
  const backfeed = useMemo(
    () =>
      (data?.edges.tie ?? []).filter(
        (tie) => deadIds.size > 0 && deadIds.has(tie.from) !== deadIds.has(tie.to),
      ),
    [data, deadIds],
  );
  const reroute = useMemo(
    () => (data && isolation && deadIds.size > 0 ? findRerouteOptions(data, deadIds, isolation, linkMetres) : []),
    [data, isolation, deadIds, linkMetres],
  );
  const deadWithoutCover = useMemo(() => {
    if (deadIds.size === 0) return 0;
    const covered = new Set(reroute.flatMap((option) => option.points.map((point) => point.dead.id)));
    return [...deadIds].filter((id) => !covered.has(id)).length;
  }, [deadIds, reroute]);

  const highlights = useMemo<AreaHighlight[]>(() => {
    if (isolation) {
      return reroute.flatMap((option) =>
        option.points.slice(0, 40).map((point) => ({
          from: pointOf(point.dead),
          to: pointOf(point.live),
          color: "#16A34A",
          label: `${point.dead.noTiangRondaan} ↔ ${point.live.noTiangRondaan} (${substationName(option.substationId)}) · ${formatMetres(point.metres)}`,
        })),
      );
    }
    const pair = linkPairs.find((item) => item.key === activePair);
    return (pair?.points ?? []).map((point) => ({
      from: pointOf(point.from),
      to: pointOf(point.to),
      color: "#7C3AED",
      label: `${point.from.noTiangRondaan} ↔ ${point.to.noTiangRondaan} · ${formatMetres(point.metres)}`,
    }));
  }, [isolation, reroute, linkPairs, activePair, substationName]);

  const focusPoles = (poles: Array<{ latitude: number | null; longitude: number | null }>) => {
    const bounds = poles.filter(located).map(pointOf);
    if (bounds.length) setFocus({ bounds });
  };

  // ── actions ──
  async function handleRecordTie(fromId: string, toId: string) {
    setIsMutating(true);
    setError("");
    try {
      await createTieEdge(token, { fromAssetId: fromId, toAssetId: toId });
      await reload();
    } catch (caught) {
      handleError(caught, "Unable to record the NOP tie.");
    } finally {
      setIsMutating(false);
    }
  }

  async function handleToggleTie(id: string, current: string) {
    setIsMutating(true);
    setError("");
    try {
      await setTieEdgeState(token, id, current === "OPEN" ? "CLOSED" : "OPEN");
      await reload();
    } catch (caught) {
      handleError(caught, "Unable to switch the NOP.");
    } finally {
      setIsMutating(false);
    }
  }

  function removeSubstation(id: string) {
    setSelected((current) => current.filter((item) => item !== id));
    if (isolation?.substationId === id) setIsolation(null);
  }

  const isolateFeeders = feederCodesBySubstation.get(isolateSubstation) ?? [];
  const totalPoles = data?.poles.length ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mt-3 flex shrink-0 flex-wrap items-end gap-3">
        <label className="block w-full max-w-xs">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Mainhead</span>
          <select
            value={mainheadFilter}
            onChange={(event) => setMainheadFilter(event.target.value)}
            className="mt-1.5 h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900"
          >
            <option value="">{areas ? "All Mainheads" : "Loading…"}</option>
            {(areas?.mainheads ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} ({row.substations.length})
              </option>
            ))}
            {areas && areas.unassigned.length > 0 ? (
              <option value={UNASSIGNED}>No Mainhead ({areas.unassigned.length})</option>
            ) : null}
          </select>
        </label>
        <div className="w-full max-w-sm">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Pencawang</span>
          <div className="mt-1.5">
            <PencawangMultiSelect
              options={filterOptions}
              selected={selectedIds}
              totalSelected={selected.length}
              disabled={!areas}
              onChange={(next) => setSelected(next)}
            />
          </div>
        </div>
        <div className="flex h-11 items-center gap-2 text-sm text-[var(--muted)]">
          {isLoading
            ? "Loading area…"
            : data
              ? `${data.substations.length} Pencawang · ${totalPoles} poles`
              : null}
        </div>
      </div>

      {error ? (
        <div className="mt-3 shrink-0 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      {!data ? (
        <p className="mt-6 text-sm text-[var(--muted)]">
          {isLoading
            ? "Loading the area network…"
            : "Pick a Mainhead, then tick its Pencawang in the Pencawang list (or Select all for the whole Mainhead)."}
        </p>
      ) : (
        <div className="mt-3 grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_320px]">
          <section className="h-[62vh] min-h-[420px] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--panel)] shadow-[var(--shadow-card)] lg:h-auto lg:min-h-0">
            <NetworkAreaMap
              data={data}
              colorOfPole={colorOfPole}
              colorOfEdge={colorOfEdge}
              deadIds={deadIds}
              highlights={highlights}
              focus={focus}
              labelOf={substationName}
            />
          </section>

          <aside className="space-y-4 lg:min-h-0 lg:overflow-y-auto lg:pr-0.5">
            {/* Area legend */}
            <div className={cardClass}>
              <div className="flex items-center justify-between gap-2">
                <p className={cardTitleClass}>Pencawang ({data.substations.length})</p>
                <div className="flex gap-0.5 rounded-md border border-[var(--line)] p-0.5 text-xs font-semibold">
                  {(
                    [
                      ["pencawang", "By Pencawang"],
                      ["feeder", "By feeder"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setColorMode(value)}
                      className={`rounded px-2 py-1 ${
                        colorMode === value ? "bg-[var(--brand)] text-[var(--on-brand)]" : "text-slate-600"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <ul className="mt-2 max-h-56 space-y-0.5 overflow-y-auto">
                {data.substations.map((row) => {
                  const poles = polesBySubstation.get(row.id) ?? [];
                  return (
                    <li key={row.id} className="flex items-center gap-1">
                      <button type="button" onClick={() => focusPoles(poles)} className={`${rowButtonClass} flex items-center gap-2`}>
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: colorOfSubstation(row.id) }}
                        />
                        <span className="min-w-0 flex-1 truncate">{row.name}</span>
                        <span className="shrink-0 text-xs text-[var(--muted)]">{poles.length}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSubstation(row.id)}
                        aria-label={`Remove ${row.name}`}
                        className="shrink-0 rounded p-1 text-slate-400 hover:text-slate-700"
                      >
                        <X size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-2 text-xs text-[var(--muted)]">
                {data.edges.radial.length} spans · {data.edges.tie.length} NOP ties
                {data.externalPoles.length ? ` · ${data.externalPoles.length} tie end(s) outside this area` : ""}
              </p>
            </div>

            {/* Isolation for maintenance */}
            <div className={`${cardClass} ${isolation ? "border-amber-300" : ""}`}>
              <p className={cardTitleClass}>Isolate for maintenance</p>
              <div className="mt-2 space-y-2">
                <select
                  value={isolateSubstation}
                  onChange={(event) => {
                    setIsolateSubstation(event.target.value);
                    setIsolation(null);
                  }}
                  className={selectClass}
                >
                  <option value="">Pencawang…</option>
                  {data.substations.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
                {isolateSubstation ? (
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setIsolation({ kind: "pencawang", substationId: isolateSubstation })}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:border-[var(--brand)]"
                    >
                      Whole Pencawang
                    </button>
                    {isolateFeeders.map((code) => (
                      <button
                        key={code}
                        type="button"
                        onClick={() =>
                          setIsolation({ kind: "feeder", substationId: isolateSubstation, feederCode: code })
                        }
                        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:border-[var(--brand)]"
                      >
                        Feeder {code}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {isolation ? (
                <div className="mt-3 rounded-lg bg-amber-50 p-3 text-amber-900">
                  <div className="flex items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-sm font-bold">
                      <ZapOff size={15} />
                      {isolation.kind === "pencawang"
                        ? `${substationName(isolation.substationId)} out`
                        : `Feeder ${isolation.feederCode} open`}
                    </p>
                    <button type="button" onClick={() => setIsolation(null)} aria-label="Clear isolation">
                      <X size={15} />
                    </button>
                  </div>
                  <p className="mt-1 text-sm">
                    <strong>{deadIds.size}</strong> pole{deadIds.size === 1 ? "" : "s"} de-energized
                    {deadIds.size > 0 ? (
                      <button
                        type="button"
                        onClick={() => focusPoles(data.poles.filter((pole) => deadIds.has(pole.id)))}
                        className="ml-1 underline"
                      >
                        show
                      </button>
                    ) : null}
                  </p>

                  <p className="mt-3 text-xs font-semibold uppercase">Back-feed via recorded ties</p>
                  {backfeed.length === 0 ? (
                    <p className="mt-1 text-sm">None recorded.</p>
                  ) : (
                    <ul className="mt-1 space-y-1">
                      {backfeed.map((tie) => {
                        const deadEnd = deadIds.has(tie.from) ? tie.from : tie.to;
                        const liveEnd = deadEnd === tie.from ? tie.to : tie.from;
                        return (
                          <li key={tie.id} className="flex items-start gap-1.5 text-sm">
                            <Zap size={14} className="mt-0.5 shrink-0" />
                            <span>
                              {tie.switchState === "CLOSED" ? "Closed NOP feeds" : "Close NOP to feed"}{" "}
                              <strong>{poleLabel(deadEnd)}</strong> from <strong>{poleLabel(liveEnd)}</strong>
                              {substationOfPole(liveEnd) ? ` (${substationName(substationOfPole(liveEnd) as string)})` : ""}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  <p className="mt-3 text-xs font-semibold uppercase">
                    Nearby live lines of other Pencawang (within {linkMetres} m)
                  </p>
                  {reroute.length === 0 ? (
                    <p className="mt-1 text-sm">No other Pencawang&apos;s poles within {linkMetres} m.</p>
                  ) : (
                    <ul className="mt-1 space-y-0.5">
                      {reroute.map((option) => (
                        <li key={option.key}>
                          <button
                            type="button"
                            onClick={() =>
                              focusPoles(option.points.flatMap((point) => [point.dead, point.live]))
                            }
                            className="w-full rounded px-1.5 py-1 text-left text-sm hover:bg-amber-100"
                          >
                            <span className="flex items-center gap-1.5 font-semibold">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: colorOfSubstation(option.substationId) }}
                              />
                              {substationName(option.substationId)} · feeder {option.feeder}
                            </span>
                            <span className="block text-xs">
                              {option.points.length} dead pole{option.points.length === 1 ? "" : "s"} within reach ·
                              nearest {formatMetres(option.nearest)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {deadIds.size > 0 ? (
                    <p className="mt-2 text-xs">
                      {deadWithoutCover === 0
                        ? "Every de-energized pole has another Pencawang's line nearby."
                        : `${deadWithoutCover} de-energized pole${deadWithoutCover === 1 ? " has" : "s have"} no other Pencawang within ${linkMetres} m.`}{" "}
                      Straight-line GPS distance — confirm on site and against TNB records.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Recorded ties between Pencawang */}
            <div className={cardClass}>
              <p className={cardTitleClass}>Ties between Pencawang ({crossTies.length})</p>
              {crossTies.length === 0 ? (
                <p className="mt-2 text-sm text-[var(--muted)]">None recorded in this area yet.</p>
              ) : (
                <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
                  {crossTies.map((tie) => (
                    <li key={tie.id} className="flex items-center justify-between gap-2 text-sm">
                      <button
                        type="button"
                        onClick={() =>
                          focusPoles(
                            [tie.from, tie.to]
                              .map((id) => poleById.get(id) ?? data.externalPoles.find((item) => item.id === id))
                              .filter((pole): pole is NonNullable<typeof pole> => Boolean(pole)),
                          )
                        }
                        className="min-w-0 flex-1 truncate text-left text-slate-700 hover:text-[var(--brand)]"
                        title={`${substationName(substationOfPole(tie.from) ?? "")} ↔ ${substationName(substationOfPole(tie.to) ?? "")}`}
                      >
                        {poleLabel(tie.from)} ↔ {poleLabel(tie.to)}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleTie(tie.id, tie.switchState)}
                        disabled={isMutating || !canMutate}
                        title={canMutate ? "Switch this NOP" : "Read-only"}
                        className={`shrink-0 rounded px-2 py-0.5 text-xs font-bold ${
                          tie.switchState === "CLOSED" ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-600"
                        } disabled:opacity-60`}
                      >
                        {tie.switchState}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Possible link points */}
            <div className={cardClass}>
              <div className="flex items-center justify-between gap-2">
                <p className={cardTitleClass}>Possible link points ({linkPairs.length})</p>
                <select
                  value={linkMetres}
                  onChange={(event) => setLinkMetres(Number(event.target.value))}
                  aria-label="Distance"
                  className="h-8 rounded-md border border-slate-300 bg-white px-1.5 text-xs text-slate-900"
                >
                  {DISTANCE_OPTIONS.map((metres) => (
                    <option key={metres} value={metres}>
                      ≤ {metres} m
                    </option>
                  ))}
                </select>
              </div>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Feeder END poles with another Pencawang&apos;s pole close by — candidates for a link /
                NOP between the two areas.
              </p>
              {linkPairs.length === 0 ? (
                <p className="mt-2 text-sm text-[var(--muted)]">
                  None within {linkMetres} m{data.substations.length < 2 ? " — load two or more neighbouring Pencawang" : ""}.
                </p>
              ) : (
                <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto">
                  {linkPairs.map((pair) => {
                    const nearest = pair.points[0];
                    const active = activePair === pair.key;
                    return (
                      <li
                        key={pair.key}
                        className={`rounded-md ${active ? "bg-[var(--brand-tint)]" : ""}`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setActivePair(active ? null : pair.key);
                            focusPoles(pair.points.flatMap((point) => [point.from, point.to]));
                          }}
                          className={rowButtonClass}
                        >
                          <span className="flex items-center gap-1.5 font-semibold">
                            <Link2 size={13} className="shrink-0" />
                            <span className="truncate">
                              {substationName(pair.fromSubstationId)} ↔ {substationName(pair.toSubstationId)}
                            </span>
                          </span>
                          <span className="block text-xs text-[var(--muted)]">
                            {pair.points.length} point{pair.points.length === 1 ? "" : "s"} · nearest{" "}
                            {formatMetres(pair.nearest)}
                            {pair.tieExists ? " · tie already recorded" : ""}
                          </span>
                        </button>
                        {active && canMutate && !tiedPoles.has(`${nearest.from.id}|${nearest.to.id}`) ? (
                          <div className="px-2 pb-2">
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => handleRecordTie(nearest.from.id, nearest.to.id)}
                              className="inline-flex items-center gap-1 rounded-md bg-[var(--brand)] px-2 py-1 text-xs font-semibold text-[var(--on-brand)] disabled:opacity-60"
                              title="Record an OPEN NOP tie between the nearest two poles"
                            >
                              <Plus size={13} />
                              Record NOP tie {nearest.from.noTiangRondaan} ↔ {nearest.to.noTiangRondaan}
                            </button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

/**
 * Pencawang picker for the area view: a dropdown listing the Pencawang of the
 * chosen Mainhead, with a search box, ticks, and Select all / Clear for the
 * rows shown. The value is the whole selection (it may include Pencawang of
 * other Mainheads picked earlier — those are left untouched).
 */
function PencawangMultiSelect({
  options,
  selected,
  totalSelected,
  disabled,
  onChange,
}: {
  options: Array<{ id: string; code: string; name: string; poleCount: number }>;
  selected: Set<string>;
  totalSelected: number;
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const needle = query.trim().toLowerCase();
  const shown = needle
    ? options.filter(
        (row) => row.name.toLowerCase().includes(needle) || row.code.toLowerCase().includes(needle),
      )
    : options;
  const shownSelected = shown.filter((row) => selected.has(row.id)).length;
  const inFilter = options.filter((row) => selected.has(row.id)).length;
  const elsewhere = totalSelected - inFilter;

  const commit = (next: Set<string>) => onChange([...next]);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    commit(next);
  };
  const selectShown = () => {
    const next = new Set(selected);
    for (const row of shown) next.add(row.id);
    commit(next);
  };
  const clearShown = () => {
    const next = new Set(selected);
    for (const row of shown) next.delete(row.id);
    commit(next);
  };

  const summary =
    totalSelected === 0
      ? options.length === 0
        ? "No Pencawang with a graph"
        : `Choose Pencawang (${options.length})`
      : `${inFilter} of ${options.length} selected${elsewhere > 0 ? ` · +${elsewhere} elsewhere` : ""}`;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="flex h-11 w-full items-center justify-between gap-2 rounded-md border border-slate-300 bg-white px-3 text-left text-sm text-slate-900 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className="truncate">{summary}</span>
        <ChevronDown size={16} className={`shrink-0 text-slate-500 transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div className="absolute z-[1200] mt-1 w-full min-w-[300px] rounded-md border border-slate-300 bg-white shadow-lg">
          <div className="border-b border-slate-200 p-2">
            <label className="relative flex h-9 items-center">
              <Search size={14} className="pointer-events-none absolute left-2.5 text-slate-400" />
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search name or code…"
                className="h-full w-full rounded border border-slate-300 bg-white pl-8 pr-2 text-sm text-slate-900"
              />
            </label>
            <div className="mt-2 flex items-center justify-between gap-2 text-xs">
              <span className="text-slate-500">
                {shownSelected} of {shown.length} ticked
              </span>
              <span className="flex gap-1">
                <button
                  type="button"
                  onClick={selectShown}
                  disabled={shown.length === 0 || shownSelected === shown.length}
                  className="rounded px-2 py-1 font-semibold text-[var(--brand)] hover:bg-slate-100 disabled:opacity-40"
                >
                  Select all{needle ? " shown" : ""}
                </button>
                <button
                  type="button"
                  onClick={clearShown}
                  disabled={shownSelected === 0}
                  className="rounded px-2 py-1 font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                >
                  Clear
                </button>
              </span>
            </div>
          </div>
          <ul className="max-h-72 overflow-y-auto py-1" role="listbox" aria-multiselectable>
            {shown.length === 0 ? (
              <li className="px-3 py-2 text-sm text-slate-500">No Pencawang match.</li>
            ) : (
              shown.map((row) => (
                <li key={row.id}>
                  <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm text-slate-800 hover:bg-slate-100">
                    <input
                      type="checkbox"
                      checked={selected.has(row.id)}
                      onChange={() => toggle(row.id)}
                      className="h-4 w-4 shrink-0 accent-[var(--brand)]"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {row.name} <span className="text-slate-500">· {row.code}</span>
                    </span>
                    <span className="shrink-0 text-xs text-slate-500">{row.poleCount} poles</span>
                  </label>
                </li>
              ))
            )}
          </ul>
          <div className="flex justify-end border-t border-slate-200 p-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md bg-[var(--brand)] px-3 py-1.5 text-xs font-semibold text-[var(--on-brand)]"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
