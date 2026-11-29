// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "lit";
import { normalizeConfig } from "../config/normalize";
import { makeFakeHass } from "../test/fake-hass";
import { favoriteLocation } from "./media-path-favorites";

const base = "media-source://media_source/local/events/";
const saved = base + "saved/";
const day = "2026-11-29";
const clip = base + "recordings/" + day + "/112233.mp4";
const jpg = clip.replace("recordings", "snapshots").replace(".mp4", ".jpg");
const dest = (id: string) => saved + id.slice(base.length);
const roots = [base, saved].flatMap((prefix) =>
  ["recordings", "snapshots"].map((name) => prefix + name)
);
const action = (operation: string) => ({
  perform_action: "script.archive",
  data: { operation, path: "{path}" },
});
const cfg = {
  type: "custom:camera-gallery-card",
  source_mode: "media",
  media_sources: roots,
  path_datetime_format: "YYYY-MM-DD/HHmmss",
  favorites: {
    mode: "media_path" as const,
    normal_prefix: base,
    saved_prefix: saved,
    save_action: action("save"),
    restore_action: action("restore"),
  },
};
let files: Set<string>;
let badListing: string | null;
let calls: string[];
let hass: ReturnType<typeof makeFakeHass>;
const cards: any[] = [];
async function open(config: Record<string, unknown> = cfg) {
  const card = document.createElement("camera-gallery-card") as any;
  cards.push(card);
  card.config = normalizeConfig(config).config;
  card._selectedDay = day;
  card._hass = hass;
  card._mediaClient.load(card.config);
  card._mediaClient.setHass(hass);
  card._showErrorToast = vi.fn();
  Object.defineProperty(card, "updateComplete", { value: Promise.resolve(true) });
  await card._mediaClient.ensureLoaded(day);
  return card;
}
function move(from: string, to: string) {
  if (!files.delete(from)) throw new Error("Source missing");
  files.add(to);
}
beforeAll(async () => {
  vi.stubGlobal("__VERSION__", "test");
  await import("../index.js");
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(day + "T12:00:00"));
  localStorage.clear();
  files = new Set([clip, jpg]);
  badListing = null;
  calls = [];
  hass = makeFakeHass();
  hass.registerWs("media_source/browse_media", ({ media_content_id }) => {
    const parent = String(media_content_id);
    calls.push(parent);
    const paths = [...files].filter((id) => id.startsWith(parent + "/"));
    const children = [
      ...new Set(paths.map((id) => id.slice(parent.length + 1).split("/")[0]!)),
    ].map((name) => ({
      title: name,
      media_content_id: parent + "/" + name,
      media_class: /^\d{4}-\d{2}-\d{2}$/.test(name)
        ? "directory"
        : name.endsWith(".jpg")
          ? "image"
          : "video",
      media_content_type: /^\d{4}-\d{2}-\d{2}$/.test(name)
        ? "directory"
        : name.endsWith(".jpg")
          ? "image/jpeg"
          : "video/mp4",
    }));
    return { children, not_shown: parent === badListing ? 1 : 0 };
  });
});
afterEach(() => {
  cards.splice(0).forEach((c) => c._stopMediaPoll());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("media path favorites", () => {
  it("collects remote favorites from any date, skips normal roots and releases the collection on exit", async () => {
    const old = dest(clip).replace(day, "2024-01-04");
    const older = dest(clip).replace(day, "2022-03-02");
    files.add(old);
    files.add(dest(jpg).replace(day, "2024-01-04"));
    const card = await open({
      ...cfg,
      favorites: { ...cfg.favorites, scope: "all" },
      thumb_sort_order: "oldest",
      max_media: 1,
    });
    calls.length = 0;
    card._toggleFilterFavorites();
    const collection = card._mediaClient.collection;
    expect(collection.complete).toBe(false);
    await collection.scan(true);
    expect(collection.complete).toBe(true);
    expect(card._currentFilteredItems().items.map((item: any) => item.src)).toEqual([old]);
    files.add(older);
    await collection.scan();
    expect(card._currentFilteredItems().items.map((item: any) => item.src)).toEqual([old, older]);
    expect(calls.every((id) => id.startsWith(saved))).toBe(true);
    const view = document.createElement("div");
    render(card.render(), view);
    expect(
      [...view.querySelectorAll(".tthumb")].map((el) => el.getAttribute("data-lazy-src"))
    ).toEqual([old]);
    expect(view.querySelector(".datepill .dateinfo .txt")?.textContent).toContain("2");
    expect(view.querySelector(".datepick")).toBeNull();
    expect(view.querySelectorAll(".tbar.with-date .tbar-left > span")).toHaveLength(2);
    card._selectCollectionPage(1);
    render(card.render(), view);
    expect(
      [...view.querySelectorAll(".tthumb")].map((el) => el.getAttribute("data-lazy-src"))
    ).toEqual([older]);
    expect(view.querySelector(".tthumb")?.textContent).toContain("2022");
    expect(card._collectionOffset(1)).toBe(1);
    badListing = roots[2]!;
    await collection.scan();
    expect(collection.complete).toBe(false);
    expect(collection.items.has(old)).toBe(true);
    badListing = null;
    files.delete(old);
    files.delete(dest(jpg).replace(day, "2024-01-04"));
    files.delete(older);
    await collection.scan();
    expect(collection.complete).toBe(true);
    expect(collection.items.size).toBe(0);
    card._toggleFilterFavorites();
    expect(card._selectedDay).toBe(day);
    expect(card._mediaClient.collection).toBeNull();
  });

  it("loads local favorites from their parents across days with scope alone", async () => {
    const old = clip.replace(day, "2023-01-01");
    files.add(old);
    const card = await open({ ...cfg, favorites: { scope: "all" } });
    card._favorites.load(card.config);
    card._favorites.toggle(old);
    calls.length = 0;
    card._toggleFilterFavorites();
    await card._mediaClient.collection.scan(true);
    expect(card._currentFilteredItems().items.map((item: any) => item.src)).toEqual([old]);
    expect(calls).toEqual([old.slice(0, old.lastIndexOf("/"))]);
  });

  it.each([false, true])(
    "reports the actual change on a cold historical day (delete=%s)",
    async (remove) => {
      const date = "2021-02-03";
      const old = dest(clip).replace(day, date);
      files.add(old);
      const card = await open({ ...cfg, favorites: { ...cfg.favorites, scope: "all" } });
      card._toggleFilterFavorites();
      await card._mediaClient.collection.scan(true);
      expect(card._mediaClient.state.dayCache.has(date)).toBe(false);
      const messages: string[] = [];
      card.addEventListener("hass-notification", (event: CustomEvent) =>
        messages.push(event.detail.message)
      );
      vi.spyOn(hass, "callService").mockImplementation(async () => {
        if (remove) files.delete(old);
      });
      await card._runCustomThumbAction(
        { ...action("custom"), name: "Test", refresh_media: true },
        { src: old },
        ""
      );
      expect(messages[0]).toContain(remove ? "Media listing changed." : "No change observed");
    }
  );

  it("pairs a cold local favorite across configured folders and hides unstarred siblings", async () => {
    const date = "2021-02-03";
    const old = clip.replace(day, date);
    const poster = jpg.replace(day, date);
    files.add(old);
    files.add(poster);
    files.add(old.replace("112233", "090000"));
    const card = await open({ ...cfg, favorites: { scope: "all" } });
    card._favorites.load(card.config);
    card._favorites.toggle(old);
    card._toggleFilterFavorites();
    await card._mediaClient.collection.scan(true);
    expect([...card._mediaClient.collection.items.keys()]).toEqual([old]);
    expect(card._mediaClient.getPairedThumbs().get(old)).toBe(poster);
    files.delete(poster);
    await card._mediaClient.collection.scan();
    expect(card._mediaClient.getPairedThumbs().has(old)).toBe(false);
  });

  it("discovers a historical local poster when the filter opens before calendar hydration", async () => {
    const date = "2020-05-03";
    const old = clip.replace(day, date);
    const poster = jpg.replace(day, date);
    files.add(old);
    files.add(poster);
    const card = await open({ ...cfg, favorites: { scope: "all" } });
    localStorage.clear();
    card._mediaClient.clearForNewRoots();
    card._favorites.load(card.config);
    card._favorites.toggle(old);
    card._toggleFilterFavorites();
    await card._mediaClient.collection.scan(true);
    expect(card._mediaClient.collection.pairs.get(old)).toBe(poster);
    files.delete(poster);
    await card._mediaClient.collection.scan();
    expect(card._mediaClient.getPairedThumbs().has(old)).toBe(false);
  });

  it("settles opposing verification predicates independently from a single folder read", async () => {
    const media = (await open())._mediaClient;
    calls.length = 0;
    const scope = { roots: [roots[0]], dayKeys: [day] };
    const results = await Promise.all([
      media.verifyGeneric(
        scope,
        (seen: (id: string) => boolean | undefined) => seen(clip) === false
      ),
      media.verifyGeneric(
        scope,
        (seen: (id: string) => boolean | undefined) => seen(clip) === true
      ),
    ]);
    expect(results).toEqual([false, true]);
    expect(calls.filter((id) => id === clip.slice(0, clip.lastIndexOf("/")))).toHaveLength(1);
  });

  it("keeps an unavailable baseline unverified and still calls the service once", async () => {
    const date = "2021-02-03";
    const old = dest(clip).replace(day, date);
    files.add(old);
    const card = await open({ ...cfg, favorites: { ...cfg.favorites, scope: "all" } });
    card._toggleFilterFavorites();
    await card._mediaClient.collection.scan(true);
    badListing = roots[2]!;
    const messages: string[] = [];
    card.addEventListener("hass-notification", (e: CustomEvent) => messages.push(e.detail.message));
    const service = vi.spyOn(hass, "callService").mockImplementation(async () => {
      badListing = null;
    });
    await card._runCustomThumbAction(
      { ...action("test"), name: "Test", refresh_media: true },
      { src: old },
      ""
    );
    expect(service).toHaveBeenCalledTimes(1);
    expect(messages[0]).toContain("could not be verified");
  });

  it("keeps a failed scope from vetoing a healthy root", async () => {
    const media = (await open())._mediaClient;
    badListing = roots[1]!;
    const results = await Promise.all([
      media.verifyGeneric(
        { roots: [roots[1]], dayKeys: [day] },
        (seen: (id: string) => boolean | undefined) => seen(jpg) === true
      ),
      media.verifyGeneric(
        { roots: [roots[0]], dayKeys: [day] },
        (seen: (id: string) => boolean | undefined) => seen(clip) === true
      ),
    ]);
    expect(results).toEqual([false, true]);
  });

  it("can report a separate deletion without publishing a half-moved favorite", async () => {
    const extra = clip.replace("112233", "090000");
    files.add(extra);
    const card = await open();
    const media = card._mediaClient;
    const before = media.mutationSnapshot(day);
    move(clip, dest(clip));
    files.delete(extra);
    card._pendingFavorite = { key: clip };
    const [pairConfirmed, actionResult] = await Promise.all([
      media.verifyGeneric(
        { dayKeys: [day] },
        (seen: (id: string) => boolean | undefined) =>
          seen(dest(clip)) === true && seen(dest(jpg)) === true
      ),
      media.refreshAfterAction(extra, day, before),
    ]);
    expect(pairConfirmed).toBe(false);
    expect(actionResult).toBe("changed");
    expect(media.getIds()).toContain(clip);
    expect(media.getIds()).not.toContain(dest(clip));
  });

  it("runs a refresh-enabled thumbnail action once and reconciles after a lost response", async () => {
    const card = await open({ ...cfg, favorites: { mode: "local" } });
    const service = vi.spyOn(hass, "callService").mockImplementation(async () => {
      files.delete(clip);
      files.delete(jpg);
      throw new Error("connection lost");
    });
    await card._runCustomThumbAction(
      { ...action("custom"), name: "Move", refresh_media: true },
      { src: clip },
      ""
    );
    expect(service).toHaveBeenCalledTimes(1);
    expect(card._showErrorToast).toHaveBeenCalledWith(
      "Move failed",
      expect.stringContaining("Media listing changed")
    );
    expect(card._mediaClient.getIds()).toEqual([]);
    expect(card._selectedDay).toBe(day);
  });

  it("matches complete path segments, preserving case and camera path", () => {
    expect(favoriteLocation(dest(clip), cfg.favorites)?.other).toBe(clip);
    expect(favoriteLocation(base + "saved-old/a", cfg.favorites)?.saved).toBe(false);
    expect(favoriteLocation(base + "A/file.mp4", cfg.favorites)?.key).not.toBe(
      favoriteLocation(base + "B/file.mp4", cfg.favorites)?.key
    );
    expect(favoriteLocation("/local/a", cfg.favorites)).toBeNull();
    expect(() =>
      normalizeConfig({ ...cfg, favorites: { ...cfg.favorites, saved_prefix: base } })
    ).toThrow();
  });

  it("saves and restores one pair, refreshes a second client and reopens with a warm cache", async () => {
    const card = await open();
    const peer = await open();
    const service = vi
      .spyOn(hass, "callService")
      .mockImplementation(async (_domain, _service, data) => {
        const saving = data?.["operation"] === "save";
        expect(data?.["path"]).toBe(
          "/media/events/" + (saving ? "" : "saved/") + clip.slice(base.length)
        );
        for (const id of [clip, jpg]) move(saving ? id : dest(id), saving ? dest(id) : id);
      });
    card._mediaClient.state.urlCache.set(clip, "/old-url");
    const pending = card._toggleFavorite({ src: clip });
    expect(card._pendingFavorite).toBeTruthy();
    await card._toggleFavorite({ src: clip });
    await pending;
    expect(card._showErrorToast).not.toHaveBeenCalled();
    expect(service).toHaveBeenCalledTimes(1);
    expect(card._mediaClient.state.urlCache.has(clip)).toBe(false);
    expect(card._mediaClient.getIds()).toEqual([dest(clip)]);
    expect(card._mediaClient.getPairedThumbs().get(dest(clip))).toBe(dest(jpg));
    peer._filterFavorites = true;
    await peer._mediaClient.ensureLoaded(day);
    expect(peer._currentFilteredItems().items.map((x: any) => x.src)).toEqual([dest(clip)]);
    const reopened = await open();
    expect(reopened._isFavorite(reopened._mediaClient.getIds()[0])).toBe(true);
    await peer._toggleFavorite({ src: dest(clip) });
    expect(peer._currentFilteredItems().items).toEqual([]);
    expect(peer._selectedDay).toBe(day);
    expect(files).toEqual(new Set([clip, jpg]));
    expect(Object.keys(localStorage).some((key) => key.startsWith("cgc_favs_"))).toBe(false);
  });

  it.each(["partial pair", "both copies", "service rejected", "partial listing"])(
    "keeps incomplete %s unconfirmed without retrying the action",
    async (failure) => {
      const card = await open();
      const service = vi.spyOn(hass, "callService").mockImplementation(async () => {
        if (failure === "service rejected") throw new Error("Denied");
        if (failure === "both copies") {
          files.add(dest(clip));
          files.add(dest(jpg));
          return;
        }
        move(clip, dest(clip));
        if (failure === "partial listing") {
          move(jpg, dest(jpg));
          badListing = roots[0]!;
        }
      });
      const pending = card._toggleFavorite({ src: clip });
      await vi.advanceTimersByTimeAsync(3000);
      await pending;
      expect(service).toHaveBeenCalledTimes(1);
      expect(card._showErrorToast).toHaveBeenCalledWith(
        "Save",
        expect.stringContaining("not confirmed")
      );
      expect(card._mediaClient.getIds()).toEqual([clip]);
      expect(card._pendingFavorite).toBeNull();
    }
  );

  it("refuses conflicting copies and keeps clips with distinct camera paths", async () => {
    files.add(dest(clip));
    const card = await open();
    expect(
      card._mediaClient.getIds().filter((id: string) => id === clip || id === dest(clip))
    ).toHaveLength(1);
    expect(card._canFavorite(clip)).toBe(false);
    const service = vi.spyOn(hass, "callService");
    await card._toggleFavorite({ src: clip });
    expect(service).not.toHaveBeenCalled();
  });

  it("disables an already split pair after reopening", async () => {
    move(clip, dest(clip));
    const card = await open();
    expect(card._canFavorite(dest(clip))).toBe(false);
    expect(card._canFavorite(jpg)).toBe(false);
    expect(card._mediaClient.getPairedThumbs().size).toBe(0);
  });

  it("does not show media controls for an empty favorites list", async () => {
    const card = await open();
    expect(
      card._renderGalleryPillById("index_counter", {
        idx: 0,
        filtered: [],
        noResultsForFilter: true,
      })
    ).toBeNull();
  });

  it("round-trips both actions, target and confirmation through the gallery editor", () => {
    const editor: any = document.createElement("camera-gallery-card-editor");
    document.body.append(editor);
    editor.hass = { ...hass, locale: { language: "en" }, themes: {} };
    editor.setConfig(cfg);
    editor._activeTab = "gallery";
    editor._v2OpenSections.set("gallery.favorites", true);
    editor._render();
    const form = editor.shadowRoot.querySelector("#favorite-settings");
    const fields = form.elements;
    expect(fields.mode.value).toBe("media_path");
    expect(fields.restore_action.value).toBe("script.archive");
    const options = {
      data: { path: "{path}" },
      target: { entity_id: "script.archive" },
      confirmation: { text: "Save?" },
    };
    fields.save_action_options.value = JSON.stringify(options);
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(form.querySelector("[role=alert]").textContent).toBe("");
    expect(editor._config.favorites.save_action).toEqual({
      perform_action: "script.archive",
      ...options,
    });
    fields.mode.value = "local";
    fields.mode.dispatchEvent(new Event("change"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(editor._config.favorites).toBeUndefined();
    editor.remove();
  });

  it("rejects a stale or inaccessible source before invoking its action", async () => {
    const card = await open();
    badListing = roots[0]!;
    const service = vi.spyOn(hass, "callService");
    await card._toggleFavorite({ src: clip });
    expect(card._showErrorToast).toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
  });

  it("confirms delayed server state despite a lost service response", async () => {
    const card = await open();
    vi.spyOn(hass, "callService").mockImplementation(async () => {
      setTimeout(() => {
        move(clip, dest(clip));
        move(jpg, dest(jpg));
      }, 250);
      throw new Error("Connection lost");
    });
    const pending = card._toggleFavorite({ src: clip });
    await vi.advanceTimersByTimeAsync(800);
    await pending;
    expect(card._showErrorToast).not.toHaveBeenCalled();
    expect(card._mediaClient.getIds()).toEqual([dest(clip)]);
  });
});
