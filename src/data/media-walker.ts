/**
 * Media-source data path. Owns the calendar discovery + day-on-demand
 * walker, the per-root browse TTL cache, the resolve queue, persistent
 * calendar/day localStorage caches, the Frigate REST direct path, and
 * Frigate snapshot pairing.
 *
 * Lifecycle parallel to {@link SensorSourceClient}:
 *   - constructor — wire the `onChange` callback the card uses for
 *     `requestUpdate()`, plus optional `resolveItemMs` for snapshot pairing.
 *   - `setHass(hass)` — called from every hass setter.
 *   - `load(config)` — called from setConfig; invalidates caches when
 *     roots / `frigate_url` / `path_datetime_format` change.
 *   - `ensureLoaded()` — orchestrator: runs Frigate REST when configured,
 *     otherwise the calendar walker.
 *   - `ensureDayLoaded(dayKey)` — Phase B; coalesces concurrent calls.
 *
 * `state` is consumed by `_buildDiagnostics()` in the card (read-only).
 * No other external readers — the legacy `this._ms` proxy never existed.
 */

import {
  DEFAULT_BROWSE_TIMEOUT_MS,
  DEFAULT_FRIGATE_API_LIMIT,
  DEFAULT_MAX_MEDIA,
  DEFAULT_RESOLVE_BATCH,
  FRIGATE_API_RETRY_AFTER_MS,
  FRIGATE_SNAPSHOT_MATCH_WINDOW_MS,
  MS_RESOLVE_FAILURE_TTL_MS,
} from "../const";
import { favoriteLocation, pairFavoriteItems } from "./media-path-favorites";
import type { CameraGalleryCardConfig } from "../config/normalize";
import type { CardItem } from "../types/media-item";
import type { HomeAssistant } from "../types/hass";
import type { MediaSourceItem } from "../types/media-source";
import {
  FRIGATE_URI_PREFIX,
  type FrigateEvent,
  fetchFrigateEvents,
  fetchFrigateEventsViaWs,
  frigateEventIdMs,
  frigateInstanceIdFromRoot,
  isFrigateRoot,
  mapFrigateEventToItem,
} from "../util/frigate";
import { FavoriteCollection } from "./favorite-collection";
import { fnv1aHash } from "../util/hash";
import { type BrowseFn, type Calendar } from "./media-tree";
import {
  GenericMediaRefresh,
  type VerifyListing,
  sameItem,
  sameItems,
  UNDATED_BUCKET,
  type MediaRefreshScope,
} from "./generic-media-refresh";
import { clusterFrigateEventsGrouped } from "./event-cluster";
import { dedupeByRelPath, pairMediaSourceThumbnails } from "./pairing";
import { dayKeyFromFields, matchPathTail, parsePathFormat, type PathFormat } from "./path-format";
import { discoverReolink, isReolinkRoot, loadReolinkDay } from "./reolink-engine";

export type Enrich = (src: string) => CardItem;
const DEFAULT_ENRICH: Enrich = (src) => ({ src });

/** A normalized media-source item — the shape stored in `state.list`. */
export interface MsItem {
  id: string;
  title: string;
  cls: string;
  mime: string;
  thumb: string;
  dtMs?: number;
}

/** A Frigate snapshot — same shape as MsItem plus a precomputed dayKey. */
export interface FrigateSnapshot extends MsItem {
  dayKey?: string | null;
}

/** Internal state shape. The card reads `list`/`loadedAt`/`calendar`/etc. via the
 * `state` getter for diagnostics; no other external reads. */
interface MediaSourceState {
  key: string;
  list: MsItem[];
  listIndex: Map<string, MsItem>;
  pairedThumbs: Map<string, string>;
  loadedAt: number;
  loading: boolean;
  roots: string[];
  urlCache: Map<string, string>;
  frigateApiFailed?: boolean;
  frigateApiFailedAt?: number;
  /** Calendar discovered for the current roots+format. Empty when Frigate
   * REST path is in use or no path-format is configured. */
  calendar: Calendar;
  /** Per-day item lists. Layout A: populated entirely on initial load.
   * Layouts B/C: populated lazily as the user navigates dates. */
  dayCache: Map<string, MsItem[]>;
  /** Frigate WS items, kept separately from `dayCache` because Frigate
   * surfaces events as a flat list (not bucketed by day). `_refreshList`
   * merges these back in alongside the dayCache buckets so they survive
   * day-navigation re-renders. Without this, a day-pick that triggers
   * `_refreshList` would drop every Frigate event from the gallery. */
  frigateItems: MsItem[];
  /** Cluster metadata keyed by the representative MsItem's id (= clip URL).
   * Populated by the Frigate WS / REST paths when `frigate_event_cluster`
   * is enabled. Read by the card's render to draw a count badge and inline
   * member thumbs when the user taps the badge. Always omitted for
   * single-member clusters — only count > 1 ends up here. */
  clusterMeta: Map<string, { count: number; members: MsItem[] }>;
}

export interface MediaSourceClientOptions {
  canPublishBackground?: () => boolean;
  onFileRemoved?: (id: string, url: string) => void;
  /** Fired after a load that mutates `list` or `urlCache` so the card can `requestUpdate()`. */
  onChange?: ((genericRefresh?: boolean) => void) | undefined;
  /** Resolve a video's authoritative ms (sensor/Frigate event-id). Only used by snapshot pairing. */
  resolveItemMs?: ((src: string) => number | null) | undefined;
}

/** `true` for any media-source URI (`media-source://…`). */
export function isMediaSourceId(v: unknown): boolean {
  return String(v ?? "").startsWith("media-source://");
}

/** Canonical key for a multi-root config. Order-independent (sorted) so the
 * cache key stays stable when the user re-orders YAML. */
export function keyFromRoots(rootsArr: readonly string[] | null | undefined): string {
  const roots = Array.isArray(rootsArr) ? rootsArr : [];
  if (!roots.length) return "";
  return roots
    .slice()
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join(" | ");
}

const ENSURE_LOADED_FRESHNESS_MS = 30_000;
const BROWSE_CACHE_TTL_MS = 60 * 60 * 1000;
const RESOLVE_TIMEOUT_MS = 12_000;

/**
 * Stateful media-source client. See module docstring.
 */
export class MediaSourceClient {
  /** Internal state. Read by `_buildDiagnostics()` for the diagnostics panel;
   * mutated only by methods on this class. */
  readonly state: MediaSourceState = makeEmptyState();
  resolveInFlight = false;
  readonly resolveQueued: Set<string> = new Set();
  /**
   * IDs that returned no URL or timed out, with the timestamp of the
   * failure. Entries older than `MS_RESOLVE_FAILURE_TTL_MS` are pruned
   * lazily when checked or queued — so transient outages recover within
   * a session. Use `isResolveFailed(id)` for the TTL-aware read.
   */
  resolveFailed: Map<string, number> = new Map();
  readonly browseTtlCache: Map<string, { ts: number; data: MediaSourceItem }> = new Map();
  /** Frigate snapshot index, populated alongside the walk when a Frigate root is configured. */
  frigateSnapshots: FrigateSnapshot[] = [];
  /** Lazy stem-keyed index over `frigateSnapshots`. Lifts the exact-stem
   * pass of `findMatchingSnapshotMediaId` from O(N) linear-scan to O(1)
   * lookup — important on cold first-paint where ~100 videos each scan a
   * snapshot library that can run into hundreds. The substring fallback
   * stays linear (it's rare, and a trie would cost more than it saves).
   *
   * `_snapshotIndexFor` is identity-compared against the current array,
   * so any reassignment of `frigateSnapshots` (`= []`, replacement list)
   * implicitly invalidates the cached index without needing a manual
   * clear at every assignment site. */
  private _snapshotIndexByStem: Map<string, FrigateSnapshot> = new Map();
  private _snapshotIndexFor: readonly FrigateSnapshot[] | null = null;
  /** `videoSrc → snapshotId` cache for the pairing fuzzy-match. */
  readonly snapshotCache: Map<string, string> = new Map();

  private _hass: HomeAssistant | null = null;
  private readonly _canPublishBackground: MediaSourceClientOptions["canPublishBackground"];
  private readonly _onFileRemoved: MediaSourceClientOptions["onFileRemoved"];
  private _config: CameraGalleryCardConfig | null = null;
  private readonly _onChange?: ((genericRefresh?: boolean) => void) | undefined;
  private _generic: GenericMediaRefresh | null = null;
  private _publishedFrigateItems: MsItem[] = [];
  private readonly _resolveItemMs: ((src: string) => number | null) | undefined;
  /**
   * Monotonically increasing generation counter. Incremented on
   * {@link clearForNewRoots} so an in-flight `ensureLoaded` from a prior
   * generation drops its results instead of overwriting fresh state. See
   * `_loadGenSnapshot` / `_isStale` below.
   */
  private _loadGeneration = 0;
  /** Previous `media_sources` snapshot used by `load()` to detect changes. */
  private _prevRootsKey = "";
  /** Previous `frigate_url` snapshot used by `load()` to detect changes. */
  private _prevFrigateUrl = "";
  /** Previous `path_datetime_format` snapshot used by `load()` to detect changes.
   * Format-only changes also invalidate item caches because the parsed
   * `dtMs` / `dayKey` for items can shift. */
  private _prevPathFormat = "";
  /** Cached compiled `path_datetime_format`. `parsePathFormat` builds a
   * regex for every segment, so this stays around until the config string
   * actually changes. Cleared in `load()` on path-format change. */
  /** Cached compiled `path_datetime_format`. `undefined` means "not yet
   * computed"; `null` means "computed and the format was empty/invalid".
   * Without this distinction, every hot-path call would re-parse `""`
   * because `if (this._compiledPathFormat)` is falsy for `null`. */
  private _compiledPathFormat: PathFormat | null | undefined = undefined;
  /** In-flight `loadDay` promises, keyed by dayKey. Coalesces concurrent
   * `ensureDayLoaded(dayKey)` calls onto one browse round. */
  private readonly _dayInFlight: Map<string, Promise<void>> = new Map();

  constructor(opts: MediaSourceClientOptions = {}) {
    this._canPublishBackground = opts.canPublishBackground;
    this._onFileRemoved = opts.onFileRemoved;
    this._onChange = opts.onChange;
    this._resolveItemMs = opts.resolveItemMs;
  }

  setHass(hass: HomeAssistant | null): void {
    this._hass = hass;
  }

  /**
   * Update the cached config. If the configured roots or Frigate REST URL
   * change, every cache slot the new roots could touch is invalidated and
   * the load generation is bumped so any in-flight `ensureLoaded` from
   * the prior config drops its results instead of overwriting fresh
   * state. Audit ID: B10.
   */
  load(config: CameraGalleryCardConfig | null): void {
    const oldFavorite = this._config?.favorites;
    const newFavorite = config?.favorites;
    const locationChanged =
      oldFavorite?.mode !== newFavorite?.mode ||
      (oldFavorite?.mode === "media_path" &&
        newFavorite?.mode === "media_path" &&
        (oldFavorite.normal_prefix !== newFavorite.normal_prefix ||
          oldFavorite.saved_prefix !== newFavorite.saved_prefix));
    this._config = config;
    const nextRootsKey = keyFromRoots(config?.media_sources ?? []);
    const nextFrigateUrl = String(config?.frigate_url ?? "");
    const nextPathFormat = String(config?.path_datetime_format ?? "");
    if (
      locationChanged ||
      nextRootsKey !== this._prevRootsKey ||
      nextFrigateUrl !== this._prevFrigateUrl ||
      nextPathFormat !== this._prevPathFormat
    ) {
      this.clearForNewRoots();
      this._prevRootsKey = nextRootsKey;
      this._prevFrigateUrl = nextFrigateUrl;
      this._prevPathFormat = nextPathFormat;
      this._compiledPathFormat = undefined;
    }
  }

  /** Compiled `path_datetime_format` with single-string memoization. Hot
   * path: `ensureDayLoaded` runs for the active day plus prev/next on
   * every render cycle, and `_dayCacheKey` recomputes `_formatSignature`
   * from a parse — multiple regex compilations per navigation event
   * without this cache. */
  private _getCompiledPathFormat(): PathFormat | null {
    if (this._compiledPathFormat !== undefined) return this._compiledPathFormat;
    const raw = this._config?.path_datetime_format ?? "";
    this._compiledPathFormat = parsePathFormat(raw);
    return this._compiledPathFormat;
  }

  /** Reset every cache slot on a roots change. Bumps the load generation
   * so an in-flight `ensureLoaded` from a prior generation drops results. */
  clearForNewRoots(): void {
    this._resolving.clear();
    this._loadGeneration++;
    this.closeCollection();
    this._generic?.dispose();
    this._generic = null;
    this._publishedFrigateItems = [];
    this.state.key = "";
    this.setList([]);
    this.state.loadedAt = 0;
    this.state.loading = false;
    this.state.roots = [];
    this.state.urlCache = new Map();
    this.resolveFailed = new Map();
    this.frigateSnapshots = [];
    this.state.frigateItems = [];
    this.snapshotCache.clear();
    this.browseTtlCache.clear();
    // Calendar-walker caches must follow the same generation. Without this,
    // a concurrent ensureDayLoaded() from the prior generation would coalesce
    // onto a stale promise and the new config sees an empty day for one
    // render cycle (review finding A1).
    this.state.calendar = { byDay: new Map(), days: [] };
    this.state.dayCache = new Map();
    this._dayInFlight.clear();
  }

  /** Drop the resolve-failed latch (e.g. on a new tile-reveal pass — gives
   * IDs that 404'd a chance again when the user scrolls back). */
  clearResolveFailed(): void {
    this.resolveFailed = new Map();
  }

  /**
   * `true` iff `id` is currently latched as failed. Side effect: prunes
   * an expired entry on read so the next `queueResolve` re-attempts it.
   * Audit ID: B4.
   */
  isResolveFailed(id: string): boolean {
    const ts = this.resolveFailed.get(id);
    if (ts === undefined) return false;
    if (Date.now() - ts > MS_RESOLVE_FAILURE_TTL_MS) {
      this.resolveFailed.delete(id);
      return false;
    }
    return true;
  }

  /** Mark the cache as stale so the next `ensureLoaded` does a fresh load. */
  invalidate(): void {
    this.state.loadedAt = 0;
  }

  /**
   * Build a new list from raw walk results — pairs same-stem video/jpg
   * siblings (or, failing that, timestamp-adjacent ones via `dtMs`) and
   * rebuilds the by-id index. Never replaces the array reference for
   * `list` so a snapshot taken from `state` stays in sync with
   * `state.list` after pairing.
   */
  readonly conflictingFiles = new Set<string>();
  // The promise also identifies the generation allowed to populate the URL cache.
  private readonly _resolving = new Map<string, Promise<string>>();

  setList(items: readonly MsItem[]): void {
    this._collectionPairs = null;
    this.conflictingFiles.clear();
    const favorites = this._config?.favorites;
    if (favorites?.mode === "media_path") {
      const ids = new Set(items.map((item) => item.id));
      items = items.filter((item) => {
        const location = favoriteLocation(item.id, favorites);
        if (!location || !ids.has(location.other)) return true;
        this.conflictingFiles.add(item.id);
        return !location.saved;
      });
    }
    const { items: paired, pairedThumbs } =
      favorites?.mode === "media_path"
        ? pairFavoriteItems(items, favorites, this.conflictingFiles)
        : pairMediaSourceThumbnails(items);
    // A complete replacement list can retire entries for any source mode.
    const remaining = new Map(items.map((item) => [item.id, item]));
    const previous = new Set([...this.state.listIndex.keys(), ...this.state.pairedThumbs.values()]);
    for (const id of previous) {
      const next = remaining.get(id);
      const old = this.state.listIndex.get(id);
      if (!next || (old && !sameItem(old, next))) this.retireFile(id);
    }
    this.state.list = paired as MsItem[];
    this.state.listIndex = new Map(paired.map((x) => [x.id, x] as const));
    this.state.pairedThumbs = pairedThumbs;
  }

  retireFile(id: string): void {
    this._onFileRemoved?.(id, this.state.urlCache.get(id) || id);
    this.state.urlCache.delete(id);
    this.resolveFailed.delete(id);
    this.resolveQueued.delete(id);
    this.snapshotCache.delete(id);
    this._resolving.delete(id);
  }

  /** All ids in current `list`. */
  getIds(): string[] {
    return Array.isArray(this.state.list) ? this.state.list.map((x) => x.id) : [];
  }

  /** `CardItem[]` for use in the gallery render. */
  getItems(enrich: Enrich = DEFAULT_ENRICH): CardItem[] {
    return dedupeByRelPath(this.getIds()).map((id) => enrich(String(id)));
  }

  getMetaById(id: string): { cls: string; mime: string; title: string; thumb: string } {
    let it = this.collection?.items.get(id) ?? this.state.listIndex.get(id);
    if (!it) {
      // Fall back to cluster members — these never enter listIndex (clustering
      // collapses them out of the gallery), but the card needs their meta to
      // render the inline-expand preview correctly.
      for (const cluster of this.state.clusterMeta.values()) {
        const m = cluster.members.find((x) => x.id === id);
        if (m) {
          it = m;
          break;
        }
      }
    }
    if (!it) return { cls: "", mime: "", title: "", thumb: "" };
    return {
      cls: it.cls || "",
      mime: it.mime || "",
      title: it.title || "",
      thumb: it.thumb || "",
    };
  }

  /** Authoritative dtMs for an `id`, if the source attached one (Frigate
   * REST event-id, Frigate URI parse). Returns `null` when absent — the
   * caller falls back to filename parsing. */
  getDtMsForId(id: string): number | null {
    const dt = (this.collection?.items.get(id) ?? this.state.listIndex.get(id))?.dtMs;
    return typeof dt === "number" && Number.isFinite(dt) ? dt : null;
  }

  getTitleById(id: string): string {
    return (this.collection?.items.get(id) ?? this.state.listIndex.get(id))?.title ?? "";
  }

  /** Read-only slice of the URL cache for render-side reads. */
  getUrlCache(): ReadonlyMap<string, string> {
    return this.state.urlCache;
  }

  /**
   * Lookup cluster metadata for a representative item. Returns null when
   * the src isn't a cluster rep (most items aren't — only those that
   * collapsed >= 2 events during the cluster pre-pass).
   */
  getClusterMeta(src: string): { count: number; members: MsItem[] } | null {
    return this.state.clusterMeta.get(src) ?? null;
  }

  /** Read-only slice of the paired thumbnails map. */
  getPairedThumbs(): ReadonlyMap<string, string> {
    if (!this.collection) return this.state.pairedThumbs;
    if (!this._collectionPairs) {
      const pairs = new Map(this.collection.pairs);
      for (const [video, poster] of this.state.pairedThumbs) {
        if (this._config?.favorites?.mode === "media_path" || !this.collection.items.has(video)) {
          pairs.set(video, poster);
        }
      }
      this._collectionPairs = pairs;
    }
    return this._collectionPairs;
  }

  /**
   * `true` while a load is in flight OR before the very first load has
   * completed.
   *
   * The `loadedAt === 0` branch covers the cold-mount race: `setConfig`
   * fires synchronously, the card's first render runs in the next
   * microtask, but `ensureLoaded`'s sub-paths only flip `state.loading`
   * to `true` after their first `await` (so possibly after the first
   * render). Without this guard, that render sees `loading: false` +
   * `list: []` and the card flashes "No media found." — and if the
   * subsequent load hits an empty result (Frigate WS with no events,
   * non-Frigate root with no `path_datetime_format`), the flash becomes
   * permanent until config changes.
   *
   * `loadedAt` is non-zero only after any load completes — including
   * the empty-result paths (see `ensureLoaded` and `_loadCalendarPath`
   * which now both set `loadedAt` + fire `_fireChange` on empty exit).
   * So once a load has actually finished, this falls back to
   * `state.loading` and correctly reports "not loading" for an
   * empty-but-loaded state, letting the card render "No media found."
   * as intended.
   */
  isLoading(): boolean {
    if (this.state.loading) return true;
    const roots = this._config?.media_sources;
    if (this.state.loadedAt === 0 && Array.isArray(roots) && roots.length > 0) {
      return true;
    }
    return false;
  }

  /**
   * Single media-id resolve. Returns `""` on failure (latched with the
   * current timestamp in `resolveFailed`; entries expire after
   * `MS_RESOLVE_FAILURE_TTL_MS`). Cached on success.
   */
  resolve(mediaId: string): Promise<string> {
    const cached = this.state.urlCache.get(mediaId);
    if (cached) return Promise.resolve(cached);
    const pending = this._resolving.get(mediaId);
    if (pending) return pending;

    if (!this._hass) {
      this.resolveFailed.set(mediaId, Date.now());
      return Promise.resolve("");
    }

    const request: Promise<string> = this._wsWithTimeout(
      { type: "media_source/resolve_media", media_content_id: mediaId, expires: 60 * 60 },
      RESOLVE_TIMEOUT_MS
    ).then(
      (response) => finish((response as { url?: string } | null)?.url || ""),
      () => finish("")
    );
    const finish = (url: string) => {
      if (this._resolving.get(mediaId) !== request) return "";
      this._resolving.delete(mediaId);
      if (url) {
        this.resolveFailed.delete(mediaId);
        this.state.urlCache.set(mediaId, url);
        this._fireChange();
      } else {
        this.resolveFailed.set(mediaId, Date.now());
      }
      return url;
    };
    this._resolving.set(mediaId, request);
    return request;
  }

  /**
   * Batch enqueue. The drain loop reads `resolveQueued` live so concurrent
   * `queueResolve` calls merge naturally into the running drain.
   */
  queueResolve(ids: readonly string[] | null | undefined): void {
    for (const id of ids ?? []) {
      if (!id) continue;
      if (this.state.urlCache.has(id)) continue;
      if (this.isResolveFailed(id)) continue;
      this.resolveQueued.add(id);
    }
    if (this.resolveInFlight) return;

    this.resolveInFlight = true;
    void (async () => {
      try {
        while (this.resolveQueued.size) {
          const chunk = Array.from(this.resolveQueued).slice(0, DEFAULT_RESOLVE_BATCH);
          chunk.forEach((x) => this.resolveQueued.delete(x));
          await Promise.allSettled(chunk.map((id) => this.resolve(id)));
          this._fireChange();
        }
      } finally {
        this.resolveInFlight = false;
      }
    })().catch(() => {
      this.resolveInFlight = false;
    });
  }

  /** (Re)build the stem-keyed snapshot index against the current
   * `frigateSnapshots`. Idempotent: callers compare `_snapshotIndexFor`
   * against the live array first to skip work on hot paths. */
  private _buildSnapshotIndex(): void {
    const map = new Map<string, FrigateSnapshot>();
    for (const snap of this.frigateSnapshots) {
      const name =
        String(snap?.id ?? "")
          .split("/")
          .pop()
          ?.toLowerCase() ?? "";
      const stem = name.replace(/\.(jpg|jpeg|png|webp)$/i, "");
      // First-write-wins on stem collisions — matches the legacy
      // `Array.find` behaviour (which also returned the first hit).
      if (stem && !map.has(stem)) map.set(stem, snap);
    }
    this._snapshotIndexByStem = map;
    this._snapshotIndexFor = this.frigateSnapshots;
  }

  /**
   * Pair a video media-source URI with its sibling Frigate snapshot.
   * Order:
   *   1. exact stem match (via lazy index — O(1))
   *   2. substring match (linear; rare path)
   *   3. fuzzy ±15s match against the video's resolved ms
   * Returns `""` and caches when nothing matches.
   */
  findMatchingSnapshotMediaId(videoId: string): string {
    const src = String(videoId ?? "").trim();
    if (!src) return "";

    if (this.snapshotCache.has(src)) {
      return this.snapshotCache.get(src) ?? "";
    }

    const videoName = (src.split("/").pop() ?? "").toLowerCase();
    const videoStem = videoName.replace(/\.(mp4|webm|mov|m4v)$/i, "");

    if (!videoStem) {
      this.snapshotCache.set(src, "");
      return "";
    }

    const snapshots = this.frigateSnapshots;
    if (!snapshots.length) {
      this.snapshotCache.set(src, "");
      return "";
    }

    // O(1) exact-stem hit via the lazy index. Most thumbnails resolve on
    // this first pass — Frigate's stems are video↔snapshot identical.
    if (this._snapshotIndexFor !== snapshots) this._buildSnapshotIndex();
    let match = this._snapshotIndexByStem.get(videoStem);

    if (!match) {
      match = snapshots.find((snap) =>
        String(snap?.id ?? "")
          .toLowerCase()
          .includes(videoStem)
      );
    }

    if (!match && this._resolveItemMs) {
      const videoMs = this._resolveItemMs(src);
      if (Number.isFinite(videoMs)) {
        let best: FrigateSnapshot | null = null;
        let bestDiff = Infinity;
        for (const snap of snapshots) {
          const snapMs = Number(snap?.dtMs);
          if (!Number.isFinite(snapMs)) continue;
          const diff = Math.abs(snapMs - (videoMs as number));
          if (diff < bestDiff) {
            best = snap;
            bestDiff = diff;
          }
        }
        if (best && bestDiff <= FRIGATE_SNAPSHOT_MATCH_WINDOW_MS) {
          match = best;
        }
      }
    }

    const result = match?.id ?? "";
    this.snapshotCache.set(src, result);
    return result;
  }

  // ─── Orchestrator + helpers ──────────────────────────────────────

  private _usesFrigateDirect(config: CameraGalleryCardConfig): boolean {
    return (
      !!config.frigate_url &&
      !!config.media_sources?.some(isFrigateRoot) &&
      (!this.state.frigateApiFailed ||
        Date.now() - (this.state.frigateApiFailedAt ?? 0) >= FRIGATE_API_RETRY_AFTER_MS)
    );
  }

  collection: FavoriteCollection | null = null;
  private _collectionPairs: ReadonlyMap<string, string> | null = null;

  closeCollection(): void {
    if (this.collection) {
      const daySnapshots = new Set(this.state.pairedThumbs.values());
      for (const id of [...this.collection.items.keys(), ...this.collection.pairs.values()]) {
        if (this.state.listIndex.has(id) || daySnapshots.has(id)) continue;
        this.state.urlCache.delete(id);
        this.resolveFailed.delete(id);
        this.resolveQueued.delete(id);
        this.snapshotCache.delete(id);
        this._resolving.delete(id);
      }
      this.collection.dispose();
    }
    this.collection = null;
    this._collectionPairs = null;
  }

  openCollection(localIds: readonly string[]): Promise<void> {
    this.closeCollection();
    const config = this._config?.favorites;
    const roots = this._genericRoots();
    const format = this._getCompiledPathFormat();
    if (!roots.length || !format || !this._hass) return Promise.resolve();
    const source = this._getGeneric(roots, format);
    const path = config?.mode === "media_path" ? config : undefined;
    const saved = path?.saved_prefix.replace(/\/+$/, "");
    const localDays = new Map<string, Set<string>>();
    if (!path) {
      for (const id of localIds) {
        if (!roots.some((root) => id.startsWith(root.replace(/\/+$/, "") + "/"))) continue;
        const parent = id.slice(0, id.lastIndexOf("/"));
        const days = localDays.get(parent) ?? new Set<string>();
        const date = dayKeyFromFields(matchPathTail(id, format) ?? {});
        if (date) days.add(date);
        localDays.set(parent, days);
      }
    }
    const parents = saved
      ? roots
          .map((r) => r.replace(/\/+$/, ""))
          .flatMap((r) =>
            r === saved || r.startsWith(saved + "/")
              ? [r]
              : saved.startsWith(r + "/")
                ? [saved]
                : []
          )
      : [...localDays.keys()];
    this.collection = new FavoriteCollection(
      [...new Set(parents)],
      format,
      (ids) => source.readFolders(ids),
      () => {
        this._collectionPairs = null;
        this._fireChange(true);
      },
      (id) => this.retireFile(id),
      path,
      path
        ? undefined
        : {
            ids: new Set(localIds),
            relatedFolders: async (selected) => {
              // The star filter can open before the initial calendar browse settles.
              const firstDate = localDays
                .get(selected[0] ?? "")
                ?.values()
                .next().value;
              if (
                firstDate &&
                format.directoryDepth &&
                !this.state.calendar.byDay.size &&
                !this.state.loadedAt
              )
                await source.day(firstDate);
              return new Map(
                selected.map((parent) => {
                  const peers = new Set([parent]);
                  if (format.directoryDepth === 0) {
                    for (const root of roots) peers.add(root.replace(/\/+$/, ""));
                  } else {
                    for (const date of localDays.get(parent) ?? []) {
                      for (const { leafId } of this.state.calendar.byDay.get(date) ?? [])
                        peers.add(leafId);
                    }
                  }
                  return [parent, [...peers]];
                })
              );
            },
          }
    );
    return this.collection.scan(true);
  }

  private _genericRoots(): readonly string[] {
    const config = this._config;
    if (
      !config ||
      (config.source_mode !== "media" && config.source_mode !== "combined") ||
      !Array.isArray(config.media_sources) ||
      config.media_sources.some(isReolinkRoot) ||
      this._usesFrigateDirect(config)
    )
      return [];
    return config.media_sources.filter((root) => !isFrigateRoot(root));
  }

  usesGenericRefresh(): boolean {
    return this._genericRoots().length > 0;
  }

  reconcileFavoriteDay(day: string): void {
    // The move verification has already published the refreshed day. Empty
    // dates are intentionally omitted from the gallery's dayCache.
    this.collection?.reconcileDay(day, this.state.dayCache.get(day) ?? []);
  }

  /** Absence of a complete day snapshot is distinct from a known empty day. */
  mutationSnapshot(day: string | null): readonly MsItem[] | undefined {
    return this._generic?.knownDay(day ?? UNDATED_BUCKET);
  }

  private async _observeActionDay(src: string, day: string | null) {
    const roots = this._genericRoots();
    const format = this._getCompiledPathFormat();
    if (
      !format ||
      !this._hass ||
      !roots.some((root) => src.startsWith(root.replace(/\/+$/, "") + "/"))
    )
      return undefined;
    let rows: readonly MsItem[] | undefined;
    const ok = await this._getGeneric(roots, format).verify(
      { dayKeys: day ? [day] : [] },
      (seen, listing) => {
        if (seen(src) === undefined) return false;
        rows = listing(day ?? UNDATED_BUCKET);
        return rows !== undefined;
      },
      false
    );
    return ok ? rows : undefined;
  }

  async beforeMediaAction(src: string, day: string | null) {
    return this.mutationSnapshot(day) ?? (await this._observeActionDay(src, day));
  }

  async refreshAfterAction(src: string, day: string | null, before: readonly MsItem[] | undefined) {
    if (!this._genericRoots().some((root) => src.startsWith(root.replace(/\/+$/, "") + "/"))) {
      this.invalidate();
      this.browseTtlCache.clear();
      await this.ensureLoaded(day ?? undefined);
      if (day && this.state.key.startsWith("reolink:")) {
        await this._loadReolinkDayInternal(
          day,
          this.state.calendar,
          (id) => this._browse(id),
          this._loadGeneration
        );
      }
      return "unverified";
    }
    const after = await this._observeActionDay(src, day);
    if (!after) return "unverified";
    if (day && (this._canPublishBackground?.() ?? true)) this.collection?.reconcileDay(day, after);
    if (!before) return "unverified";
    // Folder/leaf iteration order may differ between a warm snapshot and a
    // live browse. Compare file identity and metadata, not response order.
    const previous = new Map(before.map((item) => [item.id, item]));
    return before.length === after.length &&
      after.every((item) => sameItem(item, previous.get(item.id)))
      ? "unchanged"
      : "changed";
  }

  async verifyGeneric(scope: MediaRefreshScope, verify: VerifyListing): Promise<boolean> {
    const roots = this._genericRoots();
    const format = this._getCompiledPathFormat();
    if (!this._hass || !roots.length || !format) return false;
    return this._getGeneric(roots, format).verify(scope, verify);
  }

  /** Scoped revalidation after an external change has completed. */
  refreshGeneric(scope: MediaRefreshScope = {}): Promise<void> {
    const roots = this._genericRoots();
    const format = this._getCompiledPathFormat();
    if (!this._hass || !roots.length || !format) return Promise.resolve();
    return this._getGeneric(roots, format).refresh(scope);
  }

  /**
   * Public orchestrator. Decides between Frigate REST direct path and the
   * recursive `media_source/browse_media` walk. Called from poll + Frigate
   * event push + after setConfig.
   */
  async ensureLoaded(activeDay?: string): Promise<void> {
    const config = this._config;
    const hass = this._hass;
    if (!hass || !config) return;

    const roots = Array.isArray(config.media_sources) ? config.media_sources : [];
    if (!roots.length) return;

    if (config.frigate_url && this._usesFrigateDirect(config)) {
      await this._loadFrigateApiPath(config.frigate_url, config);
      return;
    }

    // Split the roots three ways:
    //   - Frigate roots → HA WebSocket integration (CORS-free, no `frigate_url`)
    //   - Reolink roots → dedicated engine (no path_datetime_format needed —
    //     titles are parsed in-engine).
    //   - Other roots → generic calendar walker (path-based bucketing).
    // Frigate WS items merge with whatever the other branch produces.
    // The Reolink and generic branches are currently mutually exclusive:
    // when both kinds of roots are present, Reolink wins. Supporting truly
    // mixed configs would need parallel calendar slots — out of scope here.
    const frigateRoots = roots.filter(isFrigateRoot);
    const reolinkRoots = roots.filter((r) => !isFrigateRoot(r) && isReolinkRoot(r));
    const otherRoots = roots.filter((r) => !isFrigateRoot(r) && !isReolinkRoot(r));

    // WS path is independent of `frigate_url` — don't gate it on the REST
    // API's recent-failure flag. Otherwise a transient REST failure (wrong
    // URL, network blip, CORS) takes the WS fallback offline too, leaving
    // the gallery empty for FRIGATE_API_RETRY_AFTER_MS.
    const gen = this._loadGeneration;
    let frigateItems: MsItem[] = [];
    if (frigateRoots.length > 0) {
      frigateItems = await this._fetchFrigateWsItems(frigateRoots, config);
      if (this._isStale(gen)) return;
    }
    // Persist for the lifetime of this load so subsequent `_refreshList`
    // calls (from day navigation) can re-merge Frigate items. Reset to []
    // whenever the user has no Frigate roots so a previous run's items
    // don't leak into a new config.
    this.state.frigateItems = frigateItems;

    if (reolinkRoots.length > 0) {
      await this._loadReolinkPath(reolinkRoots);
    } else if (otherRoots.length > 0) {
      await this._loadCalendarPath(otherRoots, activeDay);
    }

    if (this._isStale(gen)) return;
    if (frigateItems.length > 0) {
      // `_refreshList` already merged Frigate items into `state.list` if the
      // calendar/Reolink path ran. When no other path ran (all-Frigate
      // config, or `else if` skipped), the list is still empty — fold them
      // in here so the gallery has something to show.
      if (this.state.list.length === 0) {
        this._refreshList();
      }
      this.state.loadedAt = Date.now();
      this._fireChange();
    } else if (frigateRoots.length > 0 && otherRoots.length === 0) {
      // All-Frigate config but WS path returned nothing — surface an empty
      // list rather than spinning forever. Without the `_fireChange()` +
      // `loadedAt` here, the card's `onChange` never fires and the empty
      // state isn't pushed to the pipeline cache; the user sees a stuck
      // "No media found." with no way to recover until config changes.
      this.setList([]);
      this.state.loadedAt = Date.now();
      this._fireChange();
    }
  }

  /**
   * Fetch Frigate events via the HA WebSocket integration. Returns the items
   * directly so the caller can merge them with results from other paths.
   * Does NOT touch state.list or state.calendar — that's the caller's job.
   */
  private async _fetchFrigateWsItems(
    frigateRoots: readonly string[],
    config: CameraGalleryCardConfig
  ): Promise<MsItem[]> {
    const useBbox = !!config.frigate_thumb_bbox;
    const clusterOn = !!config.frigate_event_cluster;
    const gapSec = Number(config.frigate_event_cluster_gap_sec) || 0;
    const hass = this._hass;
    if (!hass) return [];
    const all: MsItem[] = [];
    const seenIds = new Set<string>();
    const FRIGATE_WS_LIMIT = 10000;
    // Reset cluster meta on every fetch — stale entries (from a previous
    // gap value or a since-deleted event) would otherwise linger.
    this.state.clusterMeta.clear();

    const evToItem = (ev: FrigateEvent, inst: string): MsItem | null => {
      const eventId = String(ev?.id ?? "");
      if (!eventId) return null;
      const camera = String(ev?.camera ?? "");
      if (!camera) return null;
      const id = `${FRIGATE_URI_PREFIX}/${inst}/event/clips/${camera}/${eventId}`;
      const startSec = Number(ev?.start_time ?? 0);
      const dtMs =
        Number.isFinite(startSec) && startSec > 0
          ? Math.round(startSec * 1000)
          : (frigateEventIdMs(id) ?? 0);
      if (!dtMs) return null;
      const label = String(ev?.label ?? "");
      const title = [new Date(dtMs).toLocaleString(), camera, label].filter(Boolean).join(" — ");
      return {
        id,
        title,
        cls: "video",
        mime: "video/mp4",
        thumb: useBbox
          ? `/api/frigate/${inst}/notifications/${eventId}/snapshot.jpg?bbox=1&height=200`
          : `/api/frigate/${inst}/notifications/${eventId}/thumbnail.jpg`,
        dtMs,
      };
    };

    for (const root of frigateRoots) {
      const inst = frigateInstanceIdFromRoot(root);
      if (!inst) continue;
      const rawEvents: FrigateEvent[] | null = await fetchFrigateEventsViaWs(
        hass,
        inst,
        FRIGATE_WS_LIMIT,
        { cameras: config.frigate_cameras, labels: config.frigate_labels }
      );
      if (!rawEvents) continue;
      const clusters = clusterOn
        ? clusterFrigateEventsGrouped(rawEvents, gapSec)
        : rawEvents.map((ev) => ({ rep: ev, members: [ev] }));
      for (const cluster of clusters) {
        const repItem = evToItem(cluster.rep, inst);
        if (!repItem) continue;
        if (seenIds.has(repItem.id)) continue;
        seenIds.add(repItem.id);
        all.push(repItem);
        if (cluster.members.length > 1) {
          const memberItems: MsItem[] = [];
          for (const m of cluster.members) {
            const it = evToItem(m, inst);
            if (it) memberItems.push(it);
          }
          this.state.clusterMeta.set(repItem.id, {
            count: memberItems.length,
            members: memberItems,
          });
        }
      }
    }
    all.sort((a, b) => (b.dtMs ?? 0) - (a.dtMs ?? 0));
    return all;
  }

  private async _loadFrigateApiPath(
    frigateUrl: string,
    config: CameraGalleryCardConfig
  ): Promise<void> {
    const cap = config.max_media ?? DEFAULT_MAX_MEDIA;
    const key = `frigate_api:${frigateUrl}:${cap}`;
    const sameKey = this.state.key === key;
    const fresh = sameKey && Date.now() - (this.state.loadedAt ?? 0) < ENSURE_LOADED_FRESHNESS_MS;
    if (this.state.loading || fresh) return;

    if (!sameKey) {
      this.state.key = key;
      this.setList([]);
      this.state.urlCache = new Map();
      this.resolveFailed = new Map();
      this.state.frigateApiFailed = false;
      this.state.frigateApiFailedAt = 0;
    }

    // Synchronous before any await — ensures the de-dup flag is set
    // before a concurrent caller observes it (audit B1 / R5).
    this.state.loading = true;
    const gen = this._loadGeneration;
    try {
      const items = await this._loadFrigateApi(frigateUrl, config);
      // Audit B1: drop results from a stale generation. If `clearForNewRoots`
      // ran between the await and now, our items belong to the old config.
      if (this._isStale(gen)) return;
      if (items === null) {
        this.state.frigateApiFailed = true;
        this.state.frigateApiFailedAt = Date.now();
        this.state.loading = false;
        // Fall through to walk path on next tick — same UX as the legacy code.
        setTimeout(() => void this.ensureLoaded(), 0);
        return;
      }
      this.setList(items.slice(0, cap));
      this.state.loadedAt = Date.now();
    } catch (e) {
      if (this._isStale(gen)) return;
      console.warn("CGC Frigate API load failed:", e);
      this.state.frigateApiFailed = true;
      this.state.frigateApiFailedAt = Date.now();
      this.setList([]);
    } finally {
      if (!this._isStale(gen)) {
        this.state.loading = false;
        this._fireChange();
      }
    }
  }

  private async _loadFrigateApi(
    frigateUrl: string,
    config: CameraGalleryCardConfig
  ): Promise<MsItem[] | null> {
    let base = String(frigateUrl ?? "")
      .trim()
      .replace(/\/+$/, "");
    if (!base) return null;
    if (!/^https?:\/\//i.test(base)) base = "http://" + base;

    const limit = Math.min(
      DEFAULT_FRIGATE_API_LIMIT,
      Math.max((config.max_media ?? DEFAULT_MAX_MEDIA) * 2, 100)
    );

    const rawEvents = await fetchFrigateEvents(base, limit, {
      cameras: config.frigate_cameras,
      labels: config.frigate_labels,
    });
    if (!rawEvents) return null;
    const clusterOn = !!config.frigate_event_cluster;
    const gapSec = Number(config.frigate_event_cluster_gap_sec) || 0;
    const clusters = clusterOn
      ? clusterFrigateEventsGrouped(rawEvents, gapSec)
      : rawEvents.map((ev) => ({ rep: ev, members: [ev] }));
    // Reset cluster meta — stale entries from a previous fetch would
    // otherwise linger.
    this.state.clusterMeta.clear();

    const mapMember = (ev: FrigateEvent): MsItem | null => {
      const mapped = mapFrigateEventToItem(ev, base, {
        bbox: !!config.frigate_thumb_bbox,
      });
      if (!mapped) return null;
      this.state.urlCache.set(mapped.item.id, mapped.clipUrl);
      return mapped.item as MsItem;
    };

    const items: MsItem[] = [];
    for (const cluster of clusters) {
      const repItem = mapMember(cluster.rep);
      if (!repItem) continue;
      items.push(repItem);
      if (cluster.members.length > 1) {
        const memberItems: MsItem[] = [];
        for (const m of cluster.members) {
          const it = mapMember(m);
          if (it) memberItems.push(it);
        }
        this.state.clusterMeta.set(repItem.id, {
          count: memberItems.length,
          members: memberItems,
        });
      }
    }
    return items;
  }

  /**
   * Reolink branch — dedicated engine. Bypasses `path_datetime_format`
   * entirely; the engine knows Reolink's URI shape and title format
   * intrinsically.
   * Populates `state.calendar` + `state.dayCache` the same way the
   * generic calendar path does, so the picker UI is engine-agnostic.
   */
  private async _loadReolinkPath(roots: readonly string[]): Promise<void> {
    const now = Date.now();
    const key = `reolink:${keyFromRoots(roots)}`;
    const sameKey = this.state.key === key;
    const fresh = sameKey && now - (this.state.loadedAt ?? 0) < ENSURE_LOADED_FRESHNESS_MS;
    if (this.state.loading || fresh) return;

    if (!sameKey) {
      this.state.key = key;
      this.setList([]);
      this.state.roots = roots.slice();
      this.state.urlCache = new Map();
      this.resolveFailed = new Map();
      this.state.dayCache = new Map();
    }

    this.state.loading = true;
    const gen = this._loadGeneration;
    const browseFn: BrowseFn = (id) => this._browse(id);

    try {
      const calendar = await discoverReolink(roots, browseFn, {
        isStale: () => this._isStale(gen),
      });
      if (this._isStale(gen)) return;
      this.state.calendar = calendar;

      // Auto-load newest day so the gallery isn't empty on first render.
      // Older days load lazily via `ensureDayLoaded`.
      const newest = calendar.days[0];
      if (newest) {
        const items = await loadReolinkDay(calendar, newest, browseFn, {
          isStale: () => this._isStale(gen),
        });
        if (this._isStale(gen)) return;
        this.state.dayCache.set(newest, items);
        this._refreshList();
      }

      this.state.loadedAt = Date.now();
    } catch (e) {
      if (this._isStale(gen)) return;
      console.warn("Reolink walk failed:", e);
    } finally {
      if (!this._isStale(gen)) {
        this.state.loading = false;
        this._fireChange();
      }
    }
  }

  private _loadCalendarPath(roots: readonly string[], activeDay?: string): Promise<void> {
    const format = this._getCompiledPathFormat();
    if (!format) {
      if (!this.state.loadedAt) {
        this.setList([]);
        this.state.loadedAt = Date.now();
        this._fireChange();
      }
      return Promise.resolve();
    }
    return this._getGeneric(roots, format, activeDay).poll(activeDay);
  }

  private _getGeneric(
    roots: readonly string[],
    format: PathFormat,
    activeDay?: string
  ): GenericMediaRefresh {
    if (this._generic) return this._generic;
    this.state.key = keyFromRoots(roots);
    this.state.roots = [...roots];
    this._generic = new GenericMediaRefresh({
      canPublishBackground: this._canPublishBackground,
      roots: [...new Set(roots)],
      format,
      browse: (id) => this._fetchBrowse(id),
      calendarKey: format.directoryDepth ? this._calendarCacheKey(roots, format) : null,
      dayKey: (day) => this._dayCacheKey(day),
      timeZone: () => this._hass?.config?.time_zone,
      publish: (calendar, days, settled) => {
        const firstLoad = this.state.loadedAt === 0;
        const hadItems = this.state.list.length > 0;
        if (settled) this.state.loadedAt = Date.now();
        const oldCalendar = this.state.calendar;
        this.state.calendar = calendar;
        const sorted = new Map(
          [...days]
            .filter(([, items]) => items.length)
            .map(([day, items]) => [day, this._sortDayItemsInPlace([...items])])
        );
        const previous = this.state.dayCache;
        const listChanged =
          previous.size !== sorted.size ||
          [...sorted].some(([day, items]) => !sameItems(previous.get(day) ?? [], items)) ||
          !sameItems(this._publishedFrigateItems, this.state.frigateItems);
        this.state.dayCache = sorted;
        if (listChanged) {
          this._publishedFrigateItems = this.state.frigateItems;
          this._refreshList();
        }
        if (
          listChanged ||
          firstLoad ||
          calendar.days.length !== oldCalendar.days.length ||
          calendar.days.some((day, index) => day !== oldCalendar.days[index])
        ) {
          this._fireChange(settled && (!firstLoad || hadItems));
        }
      },
    });
    this._generic.hydrate(activeDay);
    return this._generic;
  }

  async ensureDayLoaded(dayKey: string): Promise<void> {
    if (!dayKey || !this._hass) return;
    const roots = this._genericRoots();
    const format = this._getCompiledPathFormat();
    if (roots.length && format) {
      if (format.directoryDepth === 0) return;
      return this._getGeneric(roots, format, dayKey).day(dayKey);
    }
    if (this.state.dayCache.has(dayKey) || !this.state.key.startsWith("reolink:")) return;
    const inFlight = this._dayInFlight.get(dayKey);
    if (inFlight) return inFlight;
    const gen = this._loadGeneration;
    const promise = this._loadReolinkDayInternal(
      dayKey,
      this.state.calendar,
      (id) => this._browse(id),
      gen
    );
    this._dayInFlight.set(dayKey, promise);
    try {
      await promise;
    } finally {
      if (this._dayInFlight.get(dayKey) === promise) this._dayInFlight.delete(dayKey);
    }
  }

  /** Phase-B loader for Reolink dayKeys. Uses the dedicated parser and
   * uses the Reolink-specific browse+title-parse path; no localStorage
   * day-cache (Reolink browse is a single round-trip per day, so the
   * persistence is more complexity than payoff). */
  private async _loadReolinkDayInternal(
    dayKey: string,
    calendar: Calendar,
    browseFn: BrowseFn,
    gen: number
  ): Promise<void> {
    if (!calendar.byDay.has(dayKey)) {
      this.state.dayCache.set(dayKey, []);
      return;
    }
    const items = await loadReolinkDay(calendar, dayKey, browseFn, {
      isStale: () => this._isStale(gen),
    });
    if (this._isStale(gen)) return;
    this._sortDayItemsInPlace(items);
    this.state.dayCache.set(dayKey, items);
    this._refreshList();
    this._fireChange();
  }

  /** Canonical signature of a path-format. Both `_dayCacheKey` and
   * `_calendarCacheKey` derive their hash from this so the two caches stay
   * keyed in lock-step (a trailing-slash variant in YAML doesn't orphan one
   * cache while reusing the other). */
  private _formatSignature(fmt: ReturnType<typeof parsePathFormat>): string {
    if (!fmt) return "";
    return fmt.segments.map((s) => s.raw).join("/");
  }

  /** Compute the localStorage key for a given dayKey under the active config.
   *
   * `frigate_url` participates in the hash because the in-memory clients
   * already reset on `frigate_url` change (`load()` → `clearForNewRoots`),
   * but the LS entries would otherwise be re-keyed identically and serve
   * stale data from the previous Frigate instance after a switch. */
  private _dayCacheKey(dayKey: string): string | null {
    const config = this._config;
    if (!config) return null;
    const rootsKey = keyFromRoots(config.media_sources ?? []);
    const fmtSig = this._formatSignature(this._getCompiledPathFormat());
    const frigateUrl = String(config.frigate_url ?? "");
    if (!rootsKey || !fmtSig || !dayKey) return null;
    return `cgc_msday1_${fnv1aHash(`${rootsKey}|${fmtSig}|${frigateUrl}|${dayKey}`)}`;
  }

  /** Compute the localStorage key for the calendar under a given roots+format pair.
   * Includes `frigate_url` for the same staleness reason as `_dayCacheKey`. */
  private _calendarCacheKey(
    roots: readonly string[],
    fmt: ReturnType<typeof parsePathFormat>
  ): string | null {
    const rootsKey = keyFromRoots(roots);
    const fmtSig = this._formatSignature(fmt);
    const frigateUrl = String(this._config?.frigate_url ?? "");
    if (!rootsKey || !fmtSig) return null;
    return `cgc_mscal1_${fnv1aHash(`${rootsKey}|${fmtSig}|${frigateUrl}`)}`;
  }

  /** Sort one day's items in place, descending by `dtMs` with title as
   * tie-break. Callers run this once at `dayCache.set` time so the per-day
   * arrays are pre-sorted; `_refreshList` then becomes a linear concat. */
  private _sortDayItemsInPlace(items: MsItem[]): MsItem[] {
    items.sort((a, b) => {
      const am = a.dtMs ?? 0;
      const bm = b.dtMs ?? 0;
      if (bm !== am) return bm - am;
      return a.title < b.title ? 1 : a.title > b.title ? -1 : 0;
    });
    return items;
  }

  /** Flatten `dayCache` into `state.list` (sorted descending by dtMs).
   *
   * Per-day arrays are pre-sorted at insertion (see `_sortDayItemsInPlace`),
   * so this just walks the day buckets in descending dayKey order and
   * concatenates. Undated items (no parseable `dtMs`) sit in a sentinel
   * bucket and trail the dated days, matching legacy ordering where their
   * `dtMs ?? 0` placed them after every real timestamp.
   *
   * Reduces `_refreshList` from O(N log N) per day-load (full re-sort) to
   * O(K log K + N) where K is the day count — meaningful as the gallery
   * accumulates loaded days during navigation. */
  private _refreshList(): void {
    const keys: string[] = [];
    let hasUndated = false;
    for (const key of this.state.dayCache.keys()) {
      if (key === UNDATED_BUCKET) hasUndated = true;
      else keys.push(key);
    }
    keys.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const flat: MsItem[] = [];
    for (const key of keys) {
      const arr = this.state.dayCache.get(key);
      if (arr && arr.length) flat.push(...arr);
    }
    if (hasUndated) {
      const arr = this.state.dayCache.get(UNDATED_BUCKET);
      if (arr && arr.length) flat.push(...arr);
    }
    // Fold in Frigate WS items. They aren't bucketed in dayCache because
    // the WS API returns a flat event list (not a per-day index), and
    // bucketing would duplicate the integration's own sort. Merge by
    // dtMs so they interleave correctly with the calendar-walked items
    // — this is what keeps Frigate clips visible across day navigations.
    if (this.state.frigateItems.length > 0) {
      flat.push(...this.state.frigateItems);
      flat.sort((a, b) => (b.dtMs ?? 0) - (a.dtMs ?? 0));
    }
    this.setList(dedupeByRelPath(flat) as MsItem[]);
  }

  /** All discovered dayKeys in descending order. Mirrors `Calendar.days`. */
  getDays(): readonly string[] {
    return this.state.calendar.days;
  }

  /** A `gen` snapshot is stale when `clearForNewRoots` has bumped the
   * counter since it was taken. Used at every commit point inside the
   * orchestrator paths to drop results that belong to the old config. */
  private _isStale(gen: number): boolean {
    return gen !== this._loadGeneration;
  }

  private async _browse(rootId: string): Promise<MediaSourceItem | null> {
    const cached = this.browseTtlCache.get(rootId);
    if (cached && Date.now() - cached.ts < BROWSE_CACHE_TTL_MS) {
      // LRU bump: relocate to end so eviction (below) targets the
      // genuinely-coldest entry.
      this.browseTtlCache.delete(rootId);
      this.browseTtlCache.set(rootId, cached);
      return cached.data;
    }
    const data = await this._fetchBrowse(rootId);
    if (!data) return null;
    // Cap session memory: each entry holds a full `MediaSourceItem`
    // tree (folder children). For long-lived dashboards walking many
    // roots, the unbounded map drifts up over hours. 256 entries is
    // generous for any plausible use; eviction follows insertion order
    // (oldest first) since `_browse` always uses delete-then-set above.
    const BROWSE_CACHE_MAX = 256;
    if (this.browseTtlCache.size >= BROWSE_CACHE_MAX) {
      const firstKey = this.browseTtlCache.keys().next().value;
      if (firstKey !== undefined) this.browseTtlCache.delete(firstKey);
    }
    this.browseTtlCache.set(rootId, { ts: Date.now(), data });
    return data;
  }

  private async _fetchBrowse(id: string): ReturnType<BrowseFn> {
    return (await this._wsWithTimeout(
      { type: "media_source/browse_media", media_content_id: id },
      DEFAULT_BROWSE_TIMEOUT_MS
    )) as MediaSourceItem | null;
  }

  private async _wsWithTimeout(payload: object, timeoutMs: number): Promise<unknown> {
    if (!this._hass) throw new Error("MediaSourceClient: hass not set");
    const p = this._hass.callWS(payload as Parameters<HomeAssistant["callWS"]>[0]);
    const t = new Promise<never>((_, rej) =>
      setTimeout(
        () => rej(new Error(`WS timeout: ${(payload as { type?: string }).type ?? "?"}`)),
        timeoutMs
      )
    );
    return Promise.race([p, t]);
  }

  private _fireChange(genericRefresh?: boolean): void {
    this._onChange?.(genericRefresh);
  }
}

function makeEmptyState(): MediaSourceState {
  return {
    key: "",
    list: [],
    listIndex: new Map(),
    pairedThumbs: new Map(),
    loadedAt: 0,
    loading: false,
    roots: [],
    urlCache: new Map(),
    calendar: { byDay: new Map(), days: [] },
    dayCache: new Map(),
    frigateItems: [],
    clusterMeta: new Map(),
  };
}
