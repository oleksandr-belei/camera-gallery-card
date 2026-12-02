import { pairMediaSourceThumbnails } from "./pairing";
import { dayKeyFromMs } from "./datetime-parsing";
import type { MsItem } from "./media-walker";
import type { CameraGalleryCardConfig } from "../config/normalize";
import type { MediaObservation } from "./generic-media-refresh";

export type PathFavorites = Extract<
  NonNullable<CameraGalleryCardConfig["favorites"]>,
  { mode: "media_path" }
>;

export function folderPrefix(value: string): string {
  return value.replace(/\/+$/, "") + "/";
}

export function favoriteLocation(src: string, config: PathFavorites) {
  const normal = folderPrefix(config.normal_prefix);
  const saved = folderPrefix(config.saved_prefix);
  const inSaved =
    src.startsWith(saved) && (!src.startsWith(normal) || saved.length > normal.length);
  const prefix = inSaved ? saved : normal;
  if (!src.startsWith(prefix) || src.length === prefix.length) return null;
  const key = src.slice(prefix.length);
  const other = (inSaved ? normal : saved) + key;
  // Nested prefixes reserve that subtree: a second "saved/" is ambiguous.
  if (
    inSaved
      ? other.startsWith(saved) && saved.length > normal.length
      : other.startsWith(normal) && normal.length > saved.length
  )
    return null;
  return { key, saved: inSaved, other, src };
}

export type FavoriteFile = NonNullable<ReturnType<typeof favoriteLocation>>;

export function observedMove(
  files: readonly FavoriteFile[],
  moved: boolean,
  seen: MediaObservation
): boolean {
  return files.every(({ src, other }) => seen(src) === !moved && seen(other) === moved);
}

/** Keep native pairing within each archive side and date. Ambiguous stems and
 * visibly split pairs remain visible for inspection, with their action disabled. */
export function pairFavoriteItems(
  items: readonly MsItem[],
  config: PathFavorites,
  conflicts: Set<string>
) {
  const bySide = new Map<string, MsItem[]>();
  const byStem = new Map<string, { videos: MsItem[]; images: MsItem[] }>();
  for (const item of items) {
    const location = favoriteLocation(item.id, config);
    const day = item.dtMs === undefined ? "" : dayKeyFromMs(item.dtMs);
    const side = location ? String(location.saved) + "/" + day : "external";
    const group = bySide.get(side) ?? [];
    group.push(item);
    bySide.set(side, group);
    if (!location) continue;
    const name = item.id.slice(item.id.lastIndexOf("/") + 1);
    const key = day + "/" + name.replace(/\.[^.]+$/, "").toLowerCase();
    const stem = byStem.get(key) ?? { videos: [], images: [] };
    if (/\.(mp4|webm|mov|m4v)$/i.test(name)) stem.videos.push(item);
    if (/\.(jpg|jpeg|png|webp)$/i.test(name)) stem.images.push(item);
    byStem.set(key, stem);
  }
  for (const { videos, images } of byStem.values()) {
    if (!videos.length || !images.length) continue;
    for (const side of [false, true]) {
      const here = (item: MsItem) => favoriteLocation(item.id, config)!.saved === side;
      const clips = videos.filter(here);
      const stills = images.filter(here);
      if (clips.length === 1 && stills.length === 1) continue;
      for (const item of [...clips, ...stills]) conflicts.add(item.id);
    }
  }
  const pairedThumbs = new Map<string, string>();
  const hidden = new Set<string>();
  for (const group of bySide.values()) {
    const result = pairMediaSourceThumbnails(group.filter((item) => !conflicts.has(item.id)));
    for (const [video, thumb] of result.pairedThumbs) {
      pairedThumbs.set(video, thumb);
      hidden.add(thumb);
    }
  }
  return { items: items.filter((item) => !hidden.has(item.id)), pairedThumbs };
}
