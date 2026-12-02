/**
 * Calendar-first media-tree walker. Replaces the legacy depth-bounded LIFO
 * walk for `media` mode. Two phases:
 *
 *   - **Phase A — discovery**: walk only directory metadata. For each root
 *     and each `pathFormat` segment depth, descend through directories
 *     whose names match the corresponding segment. Stop at
 *     `pathFormat.directoryDepth` — the last *directory* level — and do
 *     NOT browse its children. For layout A (`directoryDepth = 0`), Phase
 *     A reduces to a single root browse + filename-driven bucketing and
 *     returns the items eagerly. For layouts B/C (`directoryDepth ≥ 1`),
 *     Phase A returns a `Calendar` mapping each available `dayKey` to the
 *     `media_content_id` of its leaf directory.
 *
 *   - **Phase B — day-on-demand**: `loadDay(calendar, dayKey)` browses each
 *     leaf-dir of `byDay.get(dayKey)`, attaches `dtMs`/`dayKey` to each
 *     file via the format, and returns the items. The caller (the
 *     `MediaSourceClient`) owns the per-day cache and callback wiring.
 *
 * The module is framework-free: it takes a `browse(id)` function and
 * returns plain data. The caller passes hass-bound `callWS`-driven browse;
 * tests pass a fake.
 */

import type { PartialDateFields } from "./date-tokens";
import {
  dayKeyFromFields,
  matchPathPrefixDepth,
  matchPathTail,
  mergeFields,
  type PathFormat,
} from "./path-format";
import type { MsItem } from "./media-walker";
import type { MediaSourceItem } from "../types/media-source";

/** Parallel browse calls during calendar discovery. Tunable. */
export const PATH_WALK_CONCURRENCY = 8;

/** A single leaf-directory in the calendar — the parent of files for a given day. */
export interface CalendarEntry {
  /** The leaf folder's `media_content_id` (browsed during Phase B). */
  readonly leafId: string;
  /** The folder name as returned by HA (debugging only). */
  readonly leafName: string;
  /** The dayKey this leaf corresponds to (`YYYY-MM-DD`). */
  readonly dayKey: string;
  /** Configured root that owns the leaf (absent in older stored calendars). */
  readonly rootId?: string;
}

/** Map of day → leaf-directories that contribute files for that day. */
export interface Calendar {
  /** `dayKey` → leaf entries (multi-root: one per root with that day). */
  readonly byDay: ReadonlyMap<string, readonly CalendarEntry[]>;
  /** Sorted descending dayKeys for the picker. */
  readonly days: readonly string[];
}

/** Result of a `discoverTree` call. */
export interface TreeDiscovery {
  /** `true` for layouts B/C (per-day browse needed); `false` for layout A. */
  readonly isLazy: boolean;
  /** Day → leaf entries. Empty when `isLazy === false` and the format
   * couldn't extract dayKeys from filenames either. */
  readonly calendar: Calendar;
  /** All items, eagerly loaded. Non-empty only when `isLazy === false`. */
  readonly eagerItems: readonly MsItem[];
}

/** Stateless browse function — `null` on failure. */
export type BrowseFn = (mediaId: string) => Promise<MediaSourceItem | null>;

/** Cooperative cancellation token — return `true` to abort the walk. */
export type IsStaleFn = () => boolean;

const DEFAULT_IS_STALE: IsStaleFn = () => false;

/**
 * Convert a raw browse-media child to an `MsItem`. Returns `null` for
 * non-renderable entries.
 */
function toMsItem(x: MediaSourceItem | undefined | null): MsItem | null {
  if (!x?.media_content_id) return null;
  const id = String(x.media_content_id);
  if (!id) return null;
  return {
    id,
    title: String(x.title ?? ""),
    cls: String(x.media_class ?? ""),
    mime: String(x.media_content_type ?? ""),
    thumb: String(x.thumbnail ?? ""),
  };
}

/** `true` for video/image-shaped children that the gallery should display. */
function isRenderable(node: MediaSourceItem): boolean {
  const t = String(node.title ?? "").toLowerCase();
  const m = String(node.media_content_type ?? "").toLowerCase();
  const c = String(node.media_class ?? "").toLowerCase();
  if (m.startsWith("image/")) return true;
  if (m.startsWith("video/")) return true;
  if (/\.(jpg|jpeg|png|webp|gif)$/i.test(t)) return true;
  if (/\.(mp4|webm|mov|m4v)$/i.test(t)) return true;
  if (c === "image" || c === "video") return true;
  return false;
}

/**
 * Run an async map over `items` with a concurrency cap. Preserves order in
 * the result. Errors are caught and the entry returns `null`.
 */
export async function mapWithConcurrency<T, U>(
  items: readonly T[],
  worker: (item: T) => Promise<U | null>,
  concurrency: number
): Promise<(U | null)[]> {
  const out: (U | null)[] = new Array(items.length).fill(null);
  let cursor = 0;
  const lanes: Promise<void>[] = [];
  const lane = async (): Promise<void> => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      const v = items[i];
      try {
        out[i] = v === undefined ? null : await worker(v);
      } catch {
        out[i] = null;
      }
    }
  };
  for (let k = 0; k < Math.min(concurrency, items.length); k++) lanes.push(lane());
  await Promise.all(lanes);
  return out;
}

/**
 * Layout-A discovery: a single browse per root, group files by dayKey
 * parsed from the filename via `pathFormat`. Returns all items eagerly.
 */
async function discoverFlat(
  roots: readonly string[],
  pathFormat: PathFormat,
  browse: BrowseFn,
  isStale: IsStaleFn
): Promise<TreeDiscovery> {
  const allItems: MsItem[] = [];
  const byDayMutable = new Map<string, CalendarEntry[]>();
  // Dedupe (rootId, dayKey) — layout A may have hundreds of files per day,
  // and we only need ONE leaf entry per root+day in the calendar (the entry
  // points at the root itself; its job is to mark "this root has files for
  // this day"). Without this, a year of daily files inflates `byDay` to
  // 365× the necessary size and bloats the persisted calendar JSON.
  const seenLeaf = new Set<string>();
  await mapWithConcurrency(
    roots,
    async (rootId: string): Promise<null> => {
      const node = await browse(rootId);
      if (isStale()) return null;
      const children = Array.isArray(node?.children) ? node.children : [];
      for (const ch of children) {
        if (!ch || !isRenderable(ch)) continue;
        const item = toMsItem(ch);
        if (!item) continue;
        // ID-based match for filesystem layouts; title fallback for sources
        // where the timestamp is only in the human-readable title.
        const fields = matchPathTail(item.id, pathFormat) ?? matchPathTail(item.title, pathFormat);
        if (fields) {
          const dayKey = dayKeyFromFields(fields);
          if (dayKey) {
            item.dtMs = buildMs(fields);
            const seenKey = `${rootId}\u0000${dayKey}`;
            if (!seenLeaf.has(seenKey)) {
              seenLeaf.add(seenKey);
              if (!byDayMutable.has(dayKey)) byDayMutable.set(dayKey, []);
              byDayMutable.get(dayKey)!.push({
                leafId: rootId,
                leafName: String(node?.title ?? ""),
                dayKey,
              });
            }
          }
        }
        allItems.push(item);
      }
      return null;
    },
    PATH_WALK_CONCURRENCY
  );
  return {
    isLazy: false,
    calendar: makeCalendar(byDayMutable),
    eagerItems: allItems,
  };
}

/**
 * Layouts B/C: walk down to `pathFormat.directoryDepth` matching the
 * descent path against the format segments. The last browsed level
 * enumerates day folders as children — those are recorded as
 * `CalendarEntry`s and never browsed during discovery.
 */
type DirectoryChild = Pick<MediaSourceItem, "title" | "media_content_id">;

/** The generic refresh can index cached directory metadata and visit only
 * branches that match the dates it is revalidating. */
export async function discoverNested(
  roots: readonly string[],
  pathFormat: PathFormat,
  browse: (id: string) => Promise<{ children?: readonly DirectoryChild[] } | null>,
  isStale: IsStaleFn,
  shouldDescend: (fields: PartialDateFields, path: readonly string[]) => boolean = () => true
): Promise<TreeDiscovery> {
  // Each frontier item is "browse this id and at depth d, the descent has
  // accumulated these date fields so far".
  interface Frontier {
    path: readonly string[];
    depth: number;
    accumulated: PartialDateFields;
  }
  // Start at depth 0 — children of each root match format[0].
  let frontier: Frontier[] = roots.map((id) => ({ path: [id], depth: 0, accumulated: {} }));
  const lastDirDepth = pathFormat.directoryDepth - 1;
  const byDay = new Map<string, CalendarEntry[]>();

  while (frontier.length > 0) {
    if (isStale()) return { isLazy: true, calendar: makeCalendar(byDay), eagerItems: [] };
    const results = await mapWithConcurrency(
      frontier,
      async (f: Frontier) => {
        const node = await browse(f.path[f.path.length - 1]!);
        if (!node) return null;
        return { ...f, node };
      },
      PATH_WALK_CONCURRENCY
    );
    const next: Frontier[] = [];
    for (const r of results) {
      if (!r) continue;
      const children = Array.isArray(r.node.children) ? r.node.children : [];
      for (const ch of children) {
        if (!ch || !ch.media_content_id) continue;
        const childName = String(ch.title ?? "");
        const segMatch = matchPathPrefixDepth(childName, pathFormat, r.depth);
        if (!segMatch) continue;
        const accumulated = mergeFields(r.accumulated, segMatch);
        if (r.depth === lastDirDepth) {
          // This child is a day-leaf folder. Record it; do not browse.
          const dayKey = dayKeyFromFields(accumulated);
          if (!dayKey) continue;
          const entry: CalendarEntry = {
            leafId: String(ch.media_content_id),
            leafName: childName,
            dayKey,
            rootId: r.path[0]!,
          };
          if (!byDay.has(dayKey)) byDay.set(dayKey, []);
          byDay.get(dayKey)!.push(entry);
        } else {
          // Intermediate directory — descend further.
          const path = [...r.path, String(ch.media_content_id)];
          if (r.path.includes(String(ch.media_content_id))) continue;
          if (!shouldDescend(accumulated, path)) continue;
          next.push({
            path,
            depth: r.depth + 1,
            accumulated,
          });
        }
      }
    }
    frontier = next;
  }

  return {
    isLazy: true,
    calendar: makeCalendar(byDay),
    eagerItems: [],
  };
}

/**
 * Public Phase-A entry point. Branches on `pathFormat.directoryDepth`.
 */
export async function discoverTree(
  roots: readonly string[],
  pathFormat: PathFormat,
  browse: BrowseFn,
  opts: { isStale?: IsStaleFn } = {}
): Promise<TreeDiscovery> {
  const isStale = opts.isStale ?? DEFAULT_IS_STALE;
  if (!roots.length) {
    return { isLazy: false, calendar: makeCalendar(new Map()), eagerItems: [] };
  }
  if (pathFormat.directoryDepth === 0) {
    return discoverFlat(roots, pathFormat, browse, isStale);
  }
  return discoverNested(roots, pathFormat, browse, isStale);
}

/**
 * Phase B: load files for a single day by browsing each leaf-dir associated
 * with that dayKey. Files are filtered to renderable, parsed against the
 * full `pathFormat`, and returned with `dtMs`/`dayKey` attached. Failures
 * (timeouts, 404s) on individual leaf-dirs are silent — we return whatever
 * was reachable.
 */
export async function loadDay(
  calendar: Calendar,
  dayKey: string,
  pathFormat: PathFormat,
  browse: BrowseFn,
  opts: { isStale?: IsStaleFn } = {}
): Promise<MsItem[]> {
  const isStale = opts.isStale ?? DEFAULT_IS_STALE;
  const entries = calendar.byDay.get(dayKey) ?? [];
  if (entries.length === 0) return [];
  const results = await mapWithConcurrency(
    entries,
    (entry) => loadLeaf(entry.leafId, pathFormat, browse, isStale),
    PATH_WALK_CONCURRENCY
  );
  const flat: MsItem[] = [];
  for (const arr of results) if (arr) flat.push(...arr);
  return flat;
}

/** null means this leaf could not be verified. [] means it was empty. */
export async function loadLeaf(
  id: string,
  pathFormat: PathFormat,
  browse: BrowseFn,
  isStale: IsStaleFn
): Promise<MsItem[] | null> {
  const node = await browse(id);
  if (isStale() || !node) return null;
  const items: MsItem[] = [];
  for (const child of node.children ?? []) {
    if (!child || !isRenderable(child)) continue;
    const item = toMsItem(child);
    if (!item) continue;
    const fields = matchPathTail(item.id, pathFormat) ?? matchPathTail(item.title, pathFormat);
    if (fields) item.dtMs = buildMs(fields);
    items.push(item);
  }
  return items;
}

/** Build a sorted-by-day `Calendar` view from a mutable map. */
export function makeCalendar(byDay: ReadonlyMap<string, readonly CalendarEntry[]>): Calendar {
  const days = Array.from(byDay.keys()).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  return { byDay, days };
}

/** Build a local-time ms from `PartialDateFields`. Returns `0` if invalid. */
function buildMs(fields: PartialDateFields): number {
  if (fields.year === undefined || fields.month === undefined || fields.day === undefined) {
    return 0;
  }
  return new Date(
    fields.year,
    fields.month - 1,
    fields.day,
    fields.hour ?? 0,
    fields.minute ?? 0,
    fields.second ?? 0
  ).getTime();
}
