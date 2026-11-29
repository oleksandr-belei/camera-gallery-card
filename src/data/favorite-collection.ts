import type { MediaSourceItem } from "../types/media-source";
import { sameItem, sameItems } from "./generic-media-refresh";
import type { MsItem } from "./media-walker";
import { folderPrefix, pairFavoriteItems, type PathFavorites } from "./media-path-favorites";
import { loadLeaf } from "./media-tree";
import { pairMediaSourceThumbnails } from "./pairing";
import type { PathFormat } from "./path-format";
import { dayKeyFromMs } from "./datetime-parsing";

type CollectionItem = MsItem & { posterId?: string };
type Folder = { children: string[]; files: CollectionItem[] };
type ReadFolders = (ids: string[]) => Promise<Map<string, MediaSourceItem | null>>;
const BATCH_SIZE = 4;
const POLL_BATCHES = 4;

/** One lightweight index for the open collection. Normal gallery day caches
 * stay independent; leaving the collection releases its directory metadata. */
export class FavoriteCollection {
  readonly items = new Map<string, CollectionItem>();
  readonly pairs = new Map<string, string>();
  readonly conflicts = new Set<string>();
  complete = false;
  get partial(): boolean {
    return this.failed;
  }
  private readonly folders = new Map<string, Folder>();
  private readonly buckets = new Map<string, Map<string, CollectionItem>>();
  private readonly published = new Map<string, string[]>();
  private todo: string[] = [];
  private visited = new Set<string>();
  private failed = false;
  private disposed = false;
  private revision = 0;
  private running: Promise<void> | null = null;

  constructor(
    private readonly roots: readonly string[],
    private readonly format: PathFormat,
    private readonly read: ReadFolders,
    private readonly onChange: () => void,
    private readonly retire: (id: string) => void,
    private readonly config?: PathFavorites,
    private readonly local?: {
      ids: ReadonlySet<string>;
      relatedFolders: (parents: string[]) => Promise<Map<string, string[]>>;
    }
  ) {}

  dispose(): void {
    this.disposed = true;
  }

  scan(initial = false): Promise<void> {
    if (this.running) return this.running;
    this.running = this.walk(initial).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async walk(initial: boolean): Promise<void> {
    if (!this.todo.length) {
      this.todo = [...this.roots];
      this.visited.clear();
      this.failed = false;
      this.complete = false;
      this.onChange();
    }
    for (let batch = 0; this.todo.length && (initial || batch < POLL_BATCHES); batch++) {
      if (this.disposed) return;
      const ids = this.todo.splice(0, BATCH_SIZE).filter((id) => !this.visited.has(id));
      for (const id of ids) this.visited.add(id);
      const generation = this.revision;
      const result = await this.readBatch(ids);
      if (generation !== this.revision) {
        for (const id of ids) this.visited.delete(id);
        this.todo.unshift(...ids);
        continue;
      }
      if (this.disposed) return;
      const dirty = new Set<string>();
      const children: string[] = [];
      for (const id of ids) {
        const folder = result.get(id);
        if (!folder) {
          this.failed = true;
          children.push(...(this.folders.get(id)?.children ?? []));
          continue;
        }
        this.replace(id, folder, dirty);
        children.push(...folder.children);
      }
      children.sort((a, b) =>
        b.slice(b.lastIndexOf("/") + 1).localeCompare(a.slice(a.lastIndexOf("/") + 1))
      );
      this.todo.unshift(...new Set(children.filter((id) => !this.visited.has(id))));
      if (!this.todo.length && !this.failed) {
        for (const id of this.folders.keys())
          if (!this.visited.has(id)) this.replace(id, null, dirty);
      }
      for (const day of dirty) this.publishDay(day);
      if (dirty.size) this.onChange();
    }
    this.complete = !this.todo.length && !this.failed;
    this.onChange();
  }

  private async readBatch(ids: string[]): Promise<Map<string, Folder>> {
    const groups = this.local ? await this.local.relatedFolders(ids) : undefined;
    const needed = groups ? [...new Set([...groups.values()].flat())] : ids;
    const folders = new Map<string, Folder>();
    for (let start = 0; start < needed.length && !this.disposed; start += BATCH_SIZE) {
      const nodes = await this.read(needed.slice(start, start + BATCH_SIZE));
      for (const [id, node] of nodes) {
        if (!node) continue;
        const files = await loadLeaf(
          id,
          this.format,
          async () => node,
          () => this.disposed
        );
        if (!files) continue;
        const prefix = folderPrefix(id);
        const children = this.local
          ? []
          : (node.children ?? [])
              .filter(
                (child) =>
                  (child.can_expand || child.media_class === "directory") &&
                  child.media_content_id.startsWith(prefix)
              )
              .map((child) => child.media_content_id);
        folders.set(id, { children, files: files.filter((item) => item.id.startsWith(prefix)) });
      }
    }
    if (!groups || !this.local) return folders;
    const selected = new Map<string, Folder>();
    for (const [parent, peers] of groups) {
      if (!peers.every((id) => folders.has(id))) continue;
      const rows = peers.flatMap((id) => folders.get(id)!.files);
      const favorites = this.localRows(rows);
      selected.set(parent, {
        children: [],
        files: favorites.filter((item) => item.id.slice(0, item.id.lastIndexOf("/")) === parent),
      });
    }
    return selected;
  }

  /** Only starred rows and their native poster IDs survive the batch. */
  private localRows(rows: readonly MsItem[]): CollectionItem[] {
    const { pairedThumbs } = pairMediaSourceThumbnails(rows);
    return rows
      .filter((item) => this.local!.ids.has(item.id))
      .map((item) => {
        const posterId = pairedThumbs.get(item.id);
        return posterId ? { ...item, posterId } : item;
      });
  }

  /** Apply a fully verified day without enumerating the archive again.
   * The next sweep still discovers previously unknown ancestor directories. */
  reconcileDay(day: string, rows: readonly MsItem[]): void {
    this.revision++;
    const byParent = new Map<string, CollectionItem[]>();
    for (const item of this.local ? this.localRows(rows) : rows) {
      if (!this.local && !this.roots.some((root) => item.id.startsWith(folderPrefix(root))))
        continue;
      const parent = item.id.slice(0, item.id.lastIndexOf("/"));
      const files = byParent.get(parent) ?? [];
      files.push(item);
      byParent.set(parent, files);
    }
    const dirty = new Set<string>();
    for (const [id, folder] of this.folders) {
      if (!byParent.has(id) && !folder.files.some((it) => it.dtMs && dayKeyFromMs(it.dtMs) === day))
        continue;
      const keep = folder.files.filter((it) => !it.dtMs || dayKeyFromMs(it.dtMs) !== day);
      this.replace(
        id,
        { children: folder.children, files: [...keep, ...(byParent.get(id) ?? [])] },
        dirty
      );
      byParent.delete(id);
    }
    for (const [id, files] of byParent) this.replace(id, { children: [], files }, dirty);
    for (const key of dirty) this.publishDay(key);
    this.onChange();
  }

  private replace(id: string, next: Folder | null, dirty: Set<string>): void {
    const dayOf = (item: MsItem) => (item.dtMs ? dayKeyFromMs(item.dtMs)! : "");
    const old = this.folders.get(id);
    if (next) this.folders.set(id, next);
    else this.folders.delete(id);
    if (
      next &&
      old &&
      sameItems(old.files, next.files) &&
      (!this.local || old.files.every((item, i) => item.posterId === next.files[i]?.posterId))
    )
      return;
    const retained = new Map(next?.files.map((item) => [item.id, item]));
    for (const item of old?.files ?? []) {
      const current = retained.get(item.id);
      if (item.posterId && item.posterId !== current?.posterId) this.retire(item.posterId);
      if (!current || item.posterId !== current.posterId || !sameItem(item, current))
        this.retire(item.id);
      const key = dayOf(item);
      this.buckets.get(key)?.delete(item.id);
      dirty.add(key);
    }
    for (const item of next?.files ?? []) {
      const key = dayOf(item);
      const bucket = this.buckets.get(key) ?? new Map<string, MsItem>();
      bucket.set(item.id, item);
      this.buckets.set(key, bucket);
      dirty.add(key);
    }
  }

  private publishDay(day: string): void {
    for (const id of this.published.get(day) ?? []) {
      this.items.delete(id);
      this.pairs.delete(id);
      this.conflicts.delete(id);
    }
    const raw = [...(this.buckets.get(day)?.values() ?? [])];
    if (!raw.length) {
      this.buckets.delete(day);
      this.published.delete(day);
      return;
    }
    this.published.set(
      day,
      raw.map((it) => it.id)
    );
    const result = this.config
      ? pairFavoriteItems(raw, this.config, this.conflicts)
      : {
          items: raw,
          pairedThumbs: raw.flatMap((item) =>
            item.posterId ? [[item.id, item.posterId] as const] : []
          ),
        };
    for (const item of result.items) this.items.set(item.id, item);
    for (const [video, jpg] of result.pairedThumbs) this.pairs.set(video, jpg);
  }
}
