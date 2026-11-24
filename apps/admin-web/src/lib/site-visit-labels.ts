import type { SiteVisitListItem } from "@/types/site-visits";

type VisitPlace = Pick<
  SiteVisitListItem,
  "surveyScope" | "pencawangName" | "pencawangCode" | "substation" | "fromPencawang" | "toPencawang"
>;

function clean(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** SAVT route as "PE A - PE B" (From → To Pencawang names); null when the
 *  visit is not a SAVT route or has no From end on record. */
export function savtRouteLabel(visit: VisitPlace): string | null {
  if (visit.surveyScope !== "SAVT") {
    return null;
  }
  const from =
    clean(visit.fromPencawang?.name) ??
    clean(visit.pencawangName) ??
    clean(visit.substation?.name) ??
    clean(visit.fromPencawang?.code);
  const to = clean(visit.toPencawang?.name) ?? clean(visit.toPencawang?.code);
  if (!from) {
    return null;
  }
  return `${from} - ${to ?? "?"}`;
}

/** Short place label for tables and titles: the route for SAVT, the
 *  Pencawang NAME (no code) for SAVR. Null when nothing is recorded. */
export function visitPlaceLabel(visit: VisitPlace): string | null {
  return (
    savtRouteLabel(visit) ??
    clean(visit.pencawangName) ??
    clean(visit.substation?.name) ??
    clean(visit.pencawangCode) ??
    clean(visit.substation?.code)
  );
}
