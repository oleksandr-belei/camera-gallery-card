import type { MediaSourceItem } from "../types/media-source";
import { dayKeyFromMs } from "./datetime-parsing";
import {
  discoverNested,
  discoverTree,
  loadLeaf,
  makeCalendar,
  mapWithConcurrency,
  PATH_WALK_CONCURRENCY,
  type BrowseFn,
  type Calendar,
  type CalendarEntry,
} from "./media-tree";
import type { MsItem } from "./media-walker";
import type { PathFormat } from "./path-format";

const CALENDAR_RETENTION = 6 * 60 * 60_000;
const DAY_RETENTION = 30 * 60_000;
const DAY_WRITE_INTERVAL = 5 * 60_000;
const ARCHIVE_INTERVAL = 15 * 60_000;
const RECENT_CHECK = 30_000;
export const UNDATED_BUCKET = "__cgc_undated__";

type Directory = {
  ts: number;
  children: readonly Pick<MediaSourceItem, "media_content_id" | "title">[];
};
type Leaf = { ts: number; items: MsItem[] };
type StoredCalendar = {
  ts: number;
  byDay: [string, readonly CalendarEntry[]][];
  days: readonly string[];
  directories?: [string, Directory][];
};
type StoredDay = Leaf & { leaves?: [string, Leaf][] };
type Work = Map<string, { poll: boolean; dates: Set<string> }>;
type DayCheck = { entries: readonly CalendarEntry[]; leaves: Map<string, MsItem[]> };

/** Refresh one or more dates in these configured generic roots. Omit roots to
 * check all of them. An empty date list means refresh the current dates. */
export interface MediaRefreshScope {
  dayKeys?: readonly string[];
  roots?: readonly string[];
}

/** Only live, complete responses from this batch may establish membership. */
export type MediaObservation = (id: string) => boolean | undefined;
type DayListing = (day: string) => readonly MsItem[] | undefined;
export type VerifyListing = (observed: MediaObservation, listing: DayListing) => boolean;
type Verification = {
  work: Work;
  verify: VerifyListing;
  accepted: boolean;
  publishDuringMutation: boolean;
};
type Commit = (listing: DayListing) => boolean;

interface Options {
  canPublishBackground?: (() => boolean) | undefined;
  roots: readonly string[];
  format: PathFormat;
  browse: BrowseFn;
  calendarKey: string | null;
  dayKey: (day: string) => string | null;
  timeZone: () => string | undefined;
  publish: (calendar: Calendar, days: Map<string, MsItem[]>, settled: boolean) => void;
}

function readSnapshot<T extends { ts: number }>(key: string, maxAge: number): T | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
    return value && Number.isFinite(value.ts) && Date.now() - value.ts <= maxAge ? value : null;
  } catch {
    return null;
  }
}

function writeSnapshot(key: string, value: { ts: number }): void {
  try {
    const previous = readSnapshot(key, Infinity);
    if (!previous || previous.ts <= value.ts) localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be disabled or full. The live gallery still works.
  }
}

export function sameItem(item: MsItem, next: MsItem | undefined): boolean {
  return (
    !!next &&
    item.id === next.id &&
    item.dtMs === next.dtMs &&
    item.title === next.title &&
    item.cls === next.cls &&
    item.mime === next.mime &&
    item.thumb === next.thumb
  );
}

export function sameItems(a: readonly MsItem[], b: readonly MsItem[]): boolean {
  return a.length === b.length && a.every((item, i) => sameItem(item, b[i]));
}

function recentDates(now: number, timeZone: string | undefined): string[] {
  const local = dayKeyFromMs(now)!;
  let home = local;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      home = ["year", "month", "day"]
        .map((part) => parts.find(({ type }) => type === part)?.value)
        .join("-");
    } catch {
      // Older or incomplete HA config can omit a supported IANA time zone.
    }
  }
  return [
    ...new Set(
      [home, local].flatMap((day) => [
        day,
        new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10),
      ])
    ),
  ];
}

/** Only complete provider listings can remove files or folders. */
function complete(node: MediaSourceItem | null): node is MediaSourceItem & {
  children: readonly MediaSourceItem[];
} {
  return (
    !!node &&
    Array.isArray(node.children) &&
    (node.not_shown === undefined || node.not_shown === 0) &&
    node.children.every(
      (child) =>
        typeof child?.media_content_id === "string" &&
        child.media_content_id.length > 0 &&
        typeof child.title === "string"
    )
  );
}

/** Calendar and leaf refreshes share one queue per generic source configuration. */
export class GenericMediaRefresh {
  private _calendar = makeCalendar(new Map());
  private _legacyCalendar: Calendar | null = null;
  private _legacyRetryAfter = 0;
  private _directories = new Map<string, Directory>();
  private _archivePaths = new Map<string, readonly string[]>();
  private _archiveTriedAt = new Map<string, number>();
  private _indexed = false;
  private _calendarWrittenAt = 0;
  private _sweepAfter = Date.now() + ARCHIVE_INTERVAL;
  private readonly _days = new Map<string, MsItem[]>();
  private readonly _leaves = new Map<string, Map<string, Leaf>>();
  private readonly _legacyDays = new Set<string>();
  private readonly _emptyDays = new Set<string>();
  private readonly _dayCheckedAt = new Map<string, number>();
  private readonly _dayWrittenAt = new Map<string, number>();
  private readonly _flatByRoot = new Map<string, MsItem[]>();
  private readonly _pendingWrites = new Map<string, StoredDay>();
  private _writeScheduled = false;
  private _pending: Work = new Map();
  private _active: Work = new Map();
  private _running: Promise<void> | null = null;
  private _epoch = 0;
  private _disposed = false;
  private readonly _folderReads: {
    ids: readonly string[];
    finish: (nodes: Map<string, MediaSourceItem | null>) => void;
  }[] = [];

  /** Collection reads yield to day loads and mutations between bounded batches. */
  readFolders(ids: readonly string[]): Promise<Map<string, MediaSourceItem | null>> {
    if (this._disposed) return Promise.resolve(new Map());
    return new Promise((finish) => {
      this._folderReads.push({ ids, finish });
      void this._schedule([], [], false);
    });
  }

  private async _readFolders(): Promise<void> {
    const reads = this._folderReads.splice(0);
    const ids = [...new Set(reads.flatMap((request) => request.ids))];
    const nodes = await mapWithConcurrency(
      ids,
      async (id) => {
        const node = await this._options.browse(id);
        return complete(node) ? node : null;
      },
      PATH_WALK_CONCURRENCY
    );
    const result = new Map(ids.map((id, index) => [id, nodes[index] ?? null]));
    for (const { finish } of reads) finish(this._disposed ? new Map() : result);
  }

  private readonly _checks = new Set<Verification>();

  async verify(
    scope: MediaRefreshScope,
    verify: VerifyListing,
    publishDuringMutation = true
  ): Promise<boolean> {
    const dates = new Set(scope.dayKeys);
    const work: Work = new Map(
      this._scopeRoots(scope).map((root) => [root, { poll: !dates.size, dates: new Set(dates) }])
    );
    if (!work.size || this._disposed) return false;
    this._supersede();
    const check = { work, verify, accepted: false, publishDuringMutation };
    this._checks.add(check);
    try {
      await this._schedule([], [], false);
      return !this._disposed && check.accepted;
    } finally {
      this._checks.delete(check);
    }
  }

  constructor(private readonly _options: Options) {
    const key = _options.calendarKey;
    const stored = key ? readSnapshot<StoredCalendar>(key, CALENDAR_RETENTION) : null;
    if (!stored || !Array.isArray(stored.byDay) || !Array.isArray(stored.days)) return;
    try {
      const byDay = new Map(
        stored.byDay.filter(
          ([day, entries]) =>
            typeof day === "string" &&
            Array.isArray(entries) &&
            entries.every((entry) => !!entry?.leafId)
        )
      );
      this._calendar = makeCalendar(byDay);
      this._calendarWrittenAt = stored.ts;
      if (Array.isArray(stored.directories)) {
        this._directories = new Map(
          stored.directories.filter(([, directory]) => Array.isArray(directory?.children))
        );
      } else {
        this._legacyCalendar = this._calendar;
      }
      for (const day of this._calendar.days) {
        if (!stored.days.includes(day)) this._emptyDays.add(day);
      }
    } catch {
      // A malformed entry is ignored and replaced by a future live discovery.
    }
  }

  hydrate(activeDay?: string): void {
    if (activeDay) this._hydrateDay(activeDay);
    for (const day of this._calendar.days.slice(0, 10)) {
      if (this._emptyDays.has(day)) continue;
      this._hydrateDay(day);
      if (!this._emptyDays.has(day)) break;
    }
    if (this._calendar.days.length) this._publish();
  }

  dispose(): void {
    this._disposed = true;
    for (const read of this._folderReads.splice(0)) read.finish(new Map());
    this._pending.clear();
    this._pendingWrites.clear();
  }

  poll(activeDay?: string): Promise<void> {
    return this._schedule(this._options.roots, activeDay ? [activeDay] : [], true);
  }

  knownDay(day: string): readonly MsItem[] | undefined {
    if (this._options.format.directoryDepth === 0) {
      return this._flatByRoot.size === this._options.roots.length
        ? (this._days.get(day) ?? [])
        : undefined;
    }
    const entries = this._calendar.byDay.get(day);
    const leaves = this._leaves.get(day);
    if (entries?.length && entries.every(({ leafId }) => leaves?.has(leafId)))
      return this._days.get(day);
    return undefined;
  }

  day(day: string): Promise<void> {
    if (this._hydrateDay(day)) this._publish();
    if (Date.now() - (this._dayCheckedAt.get(day) ?? -Infinity) < RECENT_CHECK) {
      return Promise.resolve();
    }
    return this._schedule(this._options.roots, [day], false);
  }

  refresh(scope: MediaRefreshScope): Promise<void> {
    const roots = this._scopeRoots(scope);
    if (!roots.length) return Promise.resolve();
    // A refresh after a mutation must make its own observation. Let the
    // current requests settle before starting that batch, ignoring their data.
    this._supersede();
    return this._schedule(roots, scope.dayKeys ?? [], !scope.dayKeys?.length);
  }

  private _scopeRoots(scope: MediaRefreshScope): readonly string[] {
    const requested = scope.roots;
    return requested
      ? this._options.roots.filter((root) => requested.includes(root))
      : this._options.roots;
  }

  private _supersede(): void {
    if (this._running) {
      this._epoch++;
      for (const [root, work] of this._active) this._merge(root, work.dates, work.poll);
      this._active.clear();
    }
  }

  private _merge(root: string, dates: Iterable<string>, poll: boolean): void {
    const pending = this._pending.get(root) ?? { poll: false, dates: new Set<string>() };
    pending.poll ||= poll;
    for (const date of dates) pending.dates.add(date);
    this._pending.set(root, pending);
  }

  private _schedule(
    roots: readonly string[],
    dates: readonly string[],
    poll: boolean
  ): Promise<void> {
    if (this._disposed) return Promise.resolve();
    for (const root of roots) {
      const active = this._active.get(root);
      if (active && (!poll || active.poll) && dates.every((date) => active.dates.has(date)))
        continue;
      this._merge(root, dates, poll);
    }
    this._running ??= Promise.resolve().then(async () => {
      try {
        while (
          (this._pending.size || this._checks.size || this._folderReads.length) &&
          !this._disposed
        ) {
          if (!this._pending.size && !this._checks.size) {
            await this._readFolders();
            continue;
          }
          const work = this._pending;
          this._active = work;
          this._pending = new Map();
          const epoch = this._epoch;
          const stale = () => this._disposed || epoch !== this._epoch;
          // Share physical reads for this wave only. Each verification stages
          // and validates its own scope, even when another action rejects it.
          const requests = new Map<string, ReturnType<BrowseFn>>();
          const read: BrowseFn = (id) => {
            let request = requests.get(id);
            if (!request) {
              request = this._options.browse(id).then(
                (node) => (complete(node) ? node : null),
                () => null
              );
              requests.set(id, request);
            }
            return request;
          };
          for (const check of [...this._checks]) {
            await this._run(check.work, stale, read, check);
            if (stale()) break;
            this._checks.delete(check);
          }
          if (!stale() && work.size) await this._run(work, stale, read);
          this._active = new Map();
        }
      } finally {
        this._active.clear();
        this._running = null;
      }
    });
    return this._running;
  }

  private async _run(
    work: Work,
    stale: () => boolean,
    read: BrowseFn,
    check?: Verification
  ): Promise<void> {
    const listings = new Map<string, Set<string>>();
    let incomplete = false;
    let accepted = true;
    const commit: Commit = (listing) => {
      if (!check) {
        accepted = this._options.canPublishBackground?.() ?? true;
        return accepted;
      }
      const observed: MediaObservation = (id) => {
        const root = [...work.keys()]
          .filter((r) => id.startsWith(r.replace(/\/+$/, "") + "/"))
          .sort((a, b) => b.length - a.length)[0];
        if (!root) return undefined;
        let parent = root;
        for (const part of id.slice(root.replace(/\/+$/, "").length + 1).split("/")) {
          const children = listings.get(parent);
          if (!children) return undefined;
          const next = parent.replace(/\/+$/, "") + "/" + part;
          if (!children.has(next)) return false;
          parent = next;
        }
        return true;
      };
      check.accepted = !incomplete && check.verify(observed, listing);
      accepted =
        check.accepted &&
        (check.publishDuringMutation || (this._options.canPublishBackground?.() ?? true));
      return accepted;
    };
    const browse: BrowseFn = async (id) => {
      const node = await read(id);
      if (!node?.children) {
        incomplete = true;
        return null;
      }
      if (check) listings.set(id, new Set(node.children.map((child) => child.media_content_id)));
      return node;
    };
    const started = Date.now();
    if (this._options.format.directoryDepth === 0) {
      await this._refreshFlat([...work.keys()], browse, stale, commit);
    } else {
      await this._refreshNested(work, browse, stale, started, commit);
    }
    if (!stale() && accepted) this._publish(true);
  }

  private async _refreshFlat(
    roots: string[],
    browse: BrowseFn,
    stale: () => boolean,
    commit: Commit
  ): Promise<void> {
    const { format } = this._options;
    const results = await mapWithConcurrency(
      roots,
      async (root) => {
        const node = await browse(root);
        return (
          node &&
          (await discoverTree([root], format, async () => node, { isStale: stale })).eagerItems
        );
      },
      PATH_WALK_CONCURRENCY
    );
    if (
      stale() ||
      !commit((day) =>
        results.flatMap((items) =>
          (items ?? []).filter(
            (item) => ((item.dtMs && dayKeyFromMs(item.dtMs)) || UNDATED_BUCKET) === day
          )
        )
      )
    )
      return;
    for (const [index, items] of results.entries()) {
      if (items) this._flatByRoot.set(roots[index]!, [...items]);
    }
    this._days.clear();
    for (const items of this._flatByRoot.values()) {
      for (const item of items) {
        const day = (item.dtMs !== undefined && dayKeyFromMs(item.dtMs)) || UNDATED_BUCKET;
        const existing = this._days.get(day) ?? [];
        existing.push(item);
        this._days.set(day, existing);
      }
    }
    this._calendar = makeCalendar(
      new Map(
        [...this._days.keys()].filter((day) => day !== UNDATED_BUCKET).map((day) => [day, []])
      )
    );
  }

  private async _refreshNested(
    work: Work,
    browse: BrowseFn,
    stale: () => boolean,
    started: number,
    commit: Commit
  ): Promise<void> {
    const { roots, format, calendarKey } = this._options;
    const recent = recentDates(started, this._options.timeZone());
    const newest = this._calendar.days.find((day) => !this._emptyDays.has(day));
    for (const scope of work.values()) {
      if (scope.poll) {
        for (const day of recent) scope.dates.add(day);
        if (newest) scope.dates.add(newest);
      }
    }
    const migrationDue = this._legacyCalendar && started >= this._legacyRetryAfter;
    const fullRoots = new Set(
      [...work.keys()].filter((root) => migrationDue || !this._directories.has(root))
    );
    const sweep =
      started >= this._sweepAfter && [...work.values()].some(({ poll }) => poll)
        ? [...this._archivePaths]
            .filter(([, path]) => work.has(path[0]!))
            .sort(([a], [b]) => this._archivePriority(a) - this._archivePriority(b))[0]?.[1]
        : undefined;
    const listings = new Map(this._directories);
    const previouslyEmpty = new Set(this._emptyDays);
    let changed = !this._indexed;
    let failed = false;
    let verified = false;
    await discoverNested(
      [...work.keys()],
      format,
      async (id) => {
        const node = await browse(id);
        if (stale()) return null;
        if (!node?.children) {
          failed = true;
          return listings.get(id) ?? null;
        }
        verified = true;
        const children = node.children.map(({ media_content_id, title }) => ({
          media_content_id,
          title,
        }));
        children.sort(
          (a, b) =>
            a.media_content_id.localeCompare(b.media_content_id) || a.title.localeCompare(b.title)
        );
        const old = listings.get(id)?.children;
        changed ||=
          !old ||
          old.length !== children.length ||
          children.some(
            (child, index) =>
              child.media_content_id !== old[index]?.media_content_id ||
              child.title !== old[index]?.title
          );
        listings.set(id, { ts: started, children });
        return listings.get(id)!;
      },
      stale,
      (fields, path) => {
        if (fullRoots.has(path[0]!) || sweep?.includes(path[path.length - 1]!)) return true;
        return [...(work.get(path[0]!)?.dates ?? [])].some((date) => {
          const [year, month, day] = date.split("-").map(Number);
          return (
            (fields.year === undefined || fields.year === year) &&
            (fields.month === undefined || fields.month === month) &&
            (fields.day === undefined || fields.day === day)
          );
        });
      }
    );
    if (stale()) return;
    const migrated = this._legacyCalendar && !failed && fullRoots.size === roots.length;
    let calendar = this._calendar;
    let directories = listings;
    let archivePaths = this._archivePaths;
    if (changed || migrated) {
      const reachable = new Map<string, Directory>();
      const paths = new Map<string, readonly string[]>();
      const discovery = await discoverNested(
        roots,
        format,
        async (id) => {
          const listing = listings.get(id);
          if (listing) reachable.set(id, listing);
          return listing ?? null;
        },
        stale,
        (_fields, path) => {
          paths.set(path[path.length - 1]!, path);
          return true;
        }
      );
      if (stale()) return;
      directories = reachable;
      archivePaths = paths;
      const candidates = new Map(discovery.calendar.byDay);
      const legacy = migrated ? null : this._legacyCalendar;
      for (const [day, entries] of legacy?.byDay ?? []) {
        const known = candidates.get(day) ?? [];
        const ids = new Set(known.map(({ leafId }) => leafId));
        candidates.set(day, [...known, ...entries.filter(({ leafId }) => !ids.has(leafId))]);
      }
      calendar = makeCalendar(candidates);
    }

    const first = calendar.days[0];
    for (const scope of work.values()) {
      if (scope.poll && first) scope.dates.add(first);
    }
    const dates = new Set([...work.values()].flatMap(({ dates: scope }) => [...scope]));
    const checks = new Map<string, DayCheck>();
    const refreshDay = async (day: string) => {
      const entries = calendar.byDay.get(day) ?? [];
      const needed = entries.filter(({ rootId }) => !rootId || work.get(rootId)?.dates.has(day));
      const results = await mapWithConcurrency(
        needed,
        ({ leafId }) => loadLeaf(leafId, format, browse, stale),
        PATH_WALK_CONCURRENCY
      );
      const leaves = new Map<string, MsItem[]>();
      for (const [index, items] of results.entries()) {
        if (items) leaves.set(needed[index]!.leafId, items);
      }
      checks.set(day, { entries, leaves });
    };
    // Limit concurrency across all leaves, including days contributed by several roots.
    for (const day of dates) {
      if (stale()) return;
      if (calendar.byDay.has(day)) await refreshDay(day);
    }
    if (
      [...work.values()].some(({ poll }) => poll) &&
      !calendar.days.some((day) => this._hasItems(day, checks.get(day), calendar))
    ) {
      for (const day of calendar.days
        .filter((date) => !checks.has(date) && !this._emptyDays.has(date))
        .slice(0, 10)) {
        if (stale()) return;
        for (const scope of work.values()) if (scope.poll) scope.dates.add(day);
        await refreshDay(day);
        if (this._hasItems(day, checks.get(day), calendar)) break;
      }
    }
    if (
      stale() ||
      !commit((day) => {
        if (!dates.has(day)) return undefined;
        const fresh = checks.get(day);
        return fresh ? [...fresh.leaves.values()].flatMap((items) => items) : [];
      })
    )
      return;

    if (sweep) {
      this._sweepAfter = started + ARCHIVE_INTERVAL;
      this._archiveTriedAt.set(sweep[sweep.length - 1]!, started);
    }
    if (migrated) this._legacyCalendar = null;
    else if (this._legacyCalendar && fullRoots.size === roots.length) {
      this._legacyRetryAfter = started + ARCHIVE_INTERVAL;
    }
    this._directories = directories;
    this._archivePaths = archivePaths;
    this._indexed = true;
    this._calendar = calendar;
    if (changed || migrated) this._reconcileRemoved(started);
    for (const [day, check] of checks) {
      this._hydrateDay(day);
      this._commitDay(day, check, started);
    }
    if (
      calendarKey &&
      verified &&
      !this._legacyCalendar &&
      (changed ||
        migrated ||
        started - this._calendarWrittenAt >= 60 * 60_000 ||
        previouslyEmpty.size !== this._emptyDays.size ||
        [...previouslyEmpty].some((day) => !this._emptyDays.has(day)))
    ) {
      const snapshot: StoredCalendar = {
        ts: started,
        byDay: [...this._calendar.byDay],
        days: this._calendar.days.filter((day) => !this._emptyDays.has(day)),
        directories: [...this._directories],
      };
      writeSnapshot(calendarKey, snapshot);
      this._calendarWrittenAt = started;
    }
  }

  private _archivePriority(id: string): number {
    return Math.max(this._directories.get(id)?.ts ?? 0, this._archiveTriedAt.get(id) ?? 0);
  }

  private _hasItems(day: string, check: DayCheck | undefined, calendar: Calendar): boolean {
    const entries = calendar.byDay.get(day) ?? [];
    if (this._legacyDays.has(day) && check?.leaves.size !== entries.length)
      return !!this._days.get(day)?.length;
    const previous = this._leaves.get(day);
    return entries.some(
      ({ leafId }) => (check?.leaves.get(leafId) ?? previous?.get(leafId)?.items)?.length
    );
  }

  private _hydrateDay(day: string): boolean {
    if (this._days.has(day)) return false;
    const key = this._options.dayKey(day);
    const entries = this._calendar.byDay.get(day);
    if (!key || !entries?.length) return false;
    const cached = readSnapshot<StoredDay>(key, DAY_RETENTION);
    if (!cached || !Array.isArray(cached.items)) return false;
    if (Array.isArray(cached.leaves)) {
      const ids = new Set(entries.map(({ leafId }) => leafId));
      const leaves = new Map(
        cached.leaves.filter(
          (entry) => Array.isArray(entry) && ids.has(entry[0]) && Array.isArray(entry[1]?.items)
        )
      );
      this._leaves.set(day, leaves);
      this._days.set(
        day,
        [...leaves.values()].flatMap(({ items }) => items)
      );
      if (leaves.size === ids.size && !this._days.get(day)?.length) this._emptyDays.add(day);
    } else {
      this._days.set(day, cached.items);
      this._legacyDays.add(day);
    }
    this._dayWrittenAt.set(day, cached.ts);
    return true;
  }

  private _reconcileRemoved(started: number): void {
    for (const day of this._emptyDays)
      if (!this._calendar.byDay.has(day)) this._emptyDays.delete(day);
    for (const day of this._days.keys()) {
      const entries = this._calendar.byDay.get(day);
      if (!entries?.length) {
        this._days.delete(day);
        this._leaves.delete(day);
        this._dayCheckedAt.delete(day);
        this._legacyDays.delete(day);
        this._persistDay(day, started, new Map(), []);
        continue;
      }
      const leaves = this._leaves.get(day);
      if (!leaves) continue;
      const ids = new Set(entries.map(({ leafId }) => leafId));
      const retained = new Map([...leaves].filter(([id]) => ids.has(id)));
      if (retained.size === leaves.size) continue;
      const items = [...retained.values()].flatMap((leaf) => leaf.items);
      this._leaves.set(day, retained);
      this._days.set(day, items);
      this._dayCheckedAt.delete(day);
      this._persistDay(day, started, retained, items);
    }
  }

  private _commitDay(day: string, check: DayCheck, started: number): void {
    const completeDay =
      check.leaves.size === new Set(check.entries.map(({ leafId }) => leafId)).size;
    if (completeDay) this._dayCheckedAt.set(day, started);
    // Old multi-leaf snapshots have no provenance. Retain the whole warm
    // snapshot until all contributing leaves have a verified replacement.
    if (this._legacyDays.has(day) && !completeDay) return;
    if (!check.leaves.size) return;
    const leaves = new Map(this._leaves.get(day));
    for (const [id, items] of check.leaves) leaves.set(id, { ts: started, items });
    const items = [...leaves.values()].flatMap((leaf) => leaf.items);
    this._leaves.set(day, leaves);
    const migrated = this._legacyDays.delete(day);
    const previous = this._days.get(day);
    const changed = !previous || !sameItems(previous, items);
    this._days.set(day, items);
    if (items.length) this._emptyDays.delete(day);
    else if (completeDay) this._emptyDays.add(day);
    if (changed || migrated || started - (this._dayWrittenAt.get(day) ?? 0) >= DAY_WRITE_INTERVAL) {
      this._persistDay(day, started, leaves, items);
    }
  }

  private _persistDay(day: string, ts: number, leaves: Map<string, Leaf>, items: MsItem[]): void {
    const key = this._options.dayKey(day);
    if (!key) return;
    this._dayWrittenAt.set(day, ts);
    this._pendingWrites.set(key, { ts, leaves: [...leaves], items });
    if (this._writeScheduled) return;
    this._writeScheduled = true;
    const flush = () => {
      this._writeScheduled = false;
      for (const [pendingKey, value] of this._pendingWrites) writeSnapshot(pendingKey, value);
      this._pendingWrites.clear();
    };
    if (typeof globalThis.requestIdleCallback === "function")
      globalThis.requestIdleCallback(flush, { timeout: 1000 });
    else setTimeout(flush, 0);
  }

  private _publish(settled = false): void {
    const visible = new Map([...this._calendar.byDay].filter(([day]) => !this._emptyDays.has(day)));
    this._options.publish(makeCalendar(visible), new Map(this._days), settled);
  }
}
