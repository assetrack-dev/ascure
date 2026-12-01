"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ClipboardList, Download } from "lucide-react";
import { Card, CardHead, Chip, Tbtn, type Tone } from "@/components/ui";
import { downloadWorkDoneXlsx, fetchWorkDone } from "@/lib/maintenance-tasks";
import type { ReportPeriodOptions, TaskStatus, WorkDone, WorkDoneRow } from "@/types/maintenance-tasks";

/**
 * Owner 2026-12-01 — "Work done": every Kejanggalan the company marked done (or
 * TNB verified) in the period, one row each, so the maintenance team can claim.
 * Same filters as the repair-report ZIP below it; Excel has every row.
 */

const PAGE_SIZE = 100;

const CATEGORY_LABEL: Record<WorkDoneRow["category"], string> = {
  RENTIS: "Rentis",
  CAT_TIANG: "Cat tiang",
  SELENGGARAAN: "Selenggaraan",
};

const STATUS_META: Partial<Record<TaskStatus, { label: string; tone: Tone }>> = {
  VERIFIED: { label: "Verified", tone: "success" },
  COMPLETED: { label: "Waiting for TNB", tone: "info" },
  CANNOT_REPAIR: { label: "Cannot repair", tone: "high" },
};

/** dd/mm/yyyy in Malaysia. */
function myDate(iso: string | null) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuala_Lumpur" }).format(new Date(iso));
}

function dayLabel(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(year, month - 1, date)),
  );
}

export function WorkDoneCard({
  token,
  options,
  showCompany,
  onError,
}: {
  token: string | null;
  options: ReportPeriodOptions;
  showCompany: boolean;
  onError: (failure: unknown, fallback: string) => void;
}) {
  const [data, setData] = useState<WorkDone | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [day, setDay] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [isDownloading, setIsDownloading] = useState(false);
  const key = JSON.stringify(options);

  useEffect(() => {
    const parsed = JSON.parse(key) as ReportPeriodOptions;
    if (!token || !parsed.from || !parsed.to || parsed.from > parsed.to) {
      setData(null);
      return;
    }
    setIsLoading(true);
    setDay(null);
    setPage(0);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetchWorkDone(token, parsed)
        .then((result) => {
          if (!cancelled) setData(result);
        })
        .catch((failure) => {
          if (!cancelled) onError(failure, "Unable to load the work done.");
        })
        .finally(() => {
          if (!cancelled) setIsLoading(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [key, onError, token]);

  const rows = useMemo(
    () => (data ? (day ? data.rows.filter((row) => row.day === day) : data.rows) : []),
    [data, day],
  );
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const shown = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const maxPerDay = Math.max(1, ...(data?.totals.byDay.map((entry) => entry.count) ?? [1]));
  const dateWord = options.dateBy === "VERIFIED" ? "Verified" : "Done";

  const download = async () => {
    if (!token) return;
    setIsDownloading(true);
    try {
      await downloadWorkDoneXlsx(token, options);
    } catch (failure) {
      onError(failure, "Unable to download the Excel.");
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Card>
      <CardHead
        title="Work done"
        hint="Every Kejanggalan of the period, one row each — for the claim. Excel has every row."
        actions={
          <Tbtn
            variant="secondary"
            onClick={() => void download()}
            disabled={!data || data.totals.kejanggalan === 0 || isDownloading}
          >
            <Download size={16} />
            {isDownloading ? "Preparing…" : "Excel"}
          </Tbtn>
        }
      />

      {!data ? (
        <p className="mt-4 text-[13px] text-[var(--muted)]">{isLoading ? "Loading the work done…" : "Pick a period."}</p>
      ) : data.totals.kejanggalan === 0 ? (
        <p className="mt-4 text-[13px] text-[var(--muted)]">
          Nothing {options.dateBy === "VERIFIED" ? "verified" : "marked done"} in this period with these filters.
        </p>
      ) : (
        <div className={`mt-4 space-y-4 ${isLoading ? "opacity-60" : ""}`}>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px] text-[var(--foreground)]">
            <span>
              <b className="tabular-nums">{data.totals.kejanggalan.toLocaleString()}</b> Kejanggalan
            </span>
            <span>
              <b className="tabular-nums">{data.totals.poles.toLocaleString()}</b> {data.totals.poles === 1 ? "pole" : "poles"}
            </span>
            <span>
              <b className="tabular-nums">{data.totals.pencawang.toLocaleString()}</b> Pencawang
            </span>
            <span className="flex flex-wrap gap-1.5">
              {(Object.keys(CATEGORY_LABEL) as WorkDoneRow["category"][])
                .filter((category) => data.totals.byCategory[category])
                .map((category) => (
                  <Chip key={category}>{`${CATEGORY_LABEL[category]} ${data.totals.byCategory[category]}`}</Chip>
                ))}
              {(["VERIFIED", "COMPLETED", "CANNOT_REPAIR"] as TaskStatus[])
                .filter((status) => data.totals.byStatus[status] > 0)
                .map((status) => (
                  <Chip key={status} tone={STATUS_META[status]?.tone}>
                    {`${STATUS_META[status]?.label} ${data.totals.byStatus[status]}`}
                  </Chip>
                ))}
            </span>
          </div>

          {data.truncated ? (
            <p className="text-[12.5px] font-semibold text-[var(--warning-text)]">
              Showing the first {data.limit.toLocaleString()} only — pick a shorter period or one work type.
            </p>
          ) : null}

          {/* Per day: tap a day to list only its work. */}
          <div>
            <p className="mb-1.5 text-[12.5px] font-semibold text-[var(--foreground-soft)]">
              {dateWord} per day {day ? "· showing one day" : ""}
            </p>
            <div className="flex gap-1 overflow-x-auto pb-1">
              {data.totals.byDay.map((entry) => {
                const active = day === entry.day;
                return (
                  <button
                    key={entry.day}
                    type="button"
                    onClick={() => {
                      setDay(active ? null : entry.day);
                      setPage(0);
                    }}
                    title={`${dayLabel(entry.day)}: ${entry.count} Kejanggalan`}
                    className={`flex w-[46px] shrink-0 flex-col items-center gap-1 rounded-[var(--radius-control)] border px-1 py-1.5 text-[11px] transition ${
                      active
                        ? "border-[var(--brand)] bg-[var(--brand-tint,var(--panel-muted))] text-[var(--foreground)]"
                        : "border-[var(--line)] bg-[var(--panel)] text-[var(--foreground-soft)] hover:bg-[var(--panel-muted)]"
                    }`}
                  >
                    <span className="flex h-[34px] w-full items-end justify-center">
                      <span
                        className="w-[14px] rounded-sm bg-[var(--brand)]"
                        style={{ height: `${Math.max(8, (entry.count / maxPerDay) * 100)}%` }}
                      />
                    </span>
                    <span className="font-semibold tabular-nums">{entry.count}</span>
                    <span className="whitespace-nowrap text-[10.5px] text-[var(--muted)]">{dayLabel(entry.day)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="overflow-x-auto rounded-[var(--radius-control)] border border-[var(--line)]">
            <table className="w-full min-w-[860px] border-collapse text-left text-[12.5px]">
              <thead className="bg-[var(--panel-muted)] text-[11.5px] uppercase tracking-wide text-[var(--muted)]">
                <tr>
                  <th className="px-3 py-2 font-semibold">{dateWord}</th>
                  <th className="px-3 py-2 font-semibold">Pencawang</th>
                  <th className="px-3 py-2 font-semibold">Pole</th>
                  <th className="px-3 py-2 font-semibold">Work</th>
                  <th className="px-3 py-2 font-semibold">Kejanggalan</th>
                  <th className="px-3 py-2 font-semibold">Team</th>
                  <th className="px-3 py-2 font-semibold">Status</th>
                  <th className="px-3 py-2 text-right font-semibold" title="Before / During / After photos">
                    Photos
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => {
                  const meta = STATUS_META[row.status];
                  return (
                    <tr key={row.id} className="border-t border-[var(--line)] align-top hover:bg-[var(--panel-muted)]">
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums text-[var(--foreground)]">
                        {myDate(options.dateBy === "VERIFIED" ? row.verifiedAt : row.doneAt)}
                        {options.dateBy !== "VERIFIED" && row.verifiedAt ? (
                          <span className="block text-[11px] text-[var(--muted)]">✓ {myDate(row.verifiedAt)}</span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">
                        <span className="block max-w-[220px] truncate text-[var(--foreground)]">
                          {row.pencawang.name ?? "Unnamed Pencawang"}
                        </span>
                        <span className="block text-[11px] text-[var(--muted)]">
                          {[row.pencawang.functionalLocation, showCompany ? row.company?.name : null]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-[var(--foreground)]">
                        {row.asset.noTiangLama ?? row.asset.assetCode}
                        {row.asset.noTiangLama ? (
                          <span className="block text-[11px] text-[var(--muted)]">{row.asset.assetCode}</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-[var(--foreground-soft)]">
                        {CATEGORY_LABEL[row.category]}
                        {row.repairMethod ? (
                          <span className="block max-w-[140px] truncate text-[11px] text-[var(--muted)]">
                            {row.repairMethod}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">
                        <Link
                          href={`/defects/${encodeURIComponent(row.id)}`}
                          className="font-medium text-[var(--foreground)] hover:text-[var(--brand-strong)] hover:underline"
                        >
                          {row.remark && row.remark.trim() !== row.label.trim() ? row.remark : row.label}
                        </Link>
                        {row.isNewFinding ? (
                          <span className="ml-1.5 text-[11px] font-semibold text-[var(--high-text)]">New finding</span>
                        ) : null}
                        {row.remark && row.remark.trim() !== row.label.trim() ? (
                          <span className="block text-[11px] text-[var(--muted)]">{row.label}</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-[var(--foreground-soft)]">
                        {row.team?.name ?? "—"}
                        {row.doneBy ? <span className="block text-[11px] text-[var(--muted)]">{row.doneBy}</span> : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {meta ? <Chip tone={meta.tone}>{meta.label}</Chip> : row.status}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-[var(--muted)]">
                        {row.photos.BEFORE}/{row.photos.DURING}/{row.photos.AFTER}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {pages > 1 ? (
            <div className="flex items-center justify-between gap-3 text-[12.5px] text-[var(--muted)]">
              <span>
                {page * PAGE_SIZE + 1}–{Math.min(rows.length, (page + 1) * PAGE_SIZE)} of {rows.length.toLocaleString()}
              </span>
              <span className="flex gap-1.5">
                <Tbtn variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>
                  Previous
                </Tbtn>
                <Tbtn variant="secondary" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
                  Next
                </Tbtn>
              </span>
            </div>
          ) : null}
        </div>
      )}
      <p className="mt-3 flex items-start gap-2 text-[12px] text-[var(--muted)]">
        <ClipboardList size={14} className="mt-0.5 shrink-0" />
        <span>Photos = Before / During / After. Open a Kejanggalan to see its photos and materials.</span>
      </p>
    </Card>
  );
}
