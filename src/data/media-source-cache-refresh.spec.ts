// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CameraGalleryCardConfig } from "../config/normalize";
import { DEFAULT_BROWSE_TIMEOUT_MS } from "../const";
import { makeFakeHass } from "../test/fake-hass";
import type { MediaSourceItem } from "../types/media-source";
import type { MediaSourceClient } from "./media-walker";

// Exercise the real card poll and MediaSourceClient with fake timers and HA callWS.
const ROOT = "media-source://media_source/local/recordings";
const FIRST = "2026-11-28";
const NEXT = "2026-11-29";
const POLL = 30_000;
const MINUTE = 60_000;
const START = Date.parse("2026-11-29T09:00:00Z");
const CONFIG = {
  source_mode: "media",
  media_sources: [ROOT],
  path_datetime_format: "YYYY-MM-DD/HHmmss.mp4",
} as CameraGalleryCardConfig;

interface PollingCard extends HTMLElement {
  config: CameraGalleryCardConfig;
  hass: ReturnType<typeof makeFakeHass>;
  updateComplete: Promise<boolean>;
  _mediaClient: MediaSourceClient;
  _previewVideoEl: HTMLVideoElement | null;
  _selectedIndex: number;
  _selectedDay: string | undefined;
  setConfig(config: Partial<CameraGalleryCardConfig> & { type: string }): void;
  _startMediaPoll(): void;
  _stopMediaPoll(): void;
  _onMediaVisibilityChange(): void;
}

function dayFolder(day: string, root = ROOT, nested = false): string {
  return `${root}/${nested ? day.split("-").join("/") : day}`;
}

function item(id: string, children?: MediaSourceItem[]): MediaSourceItem {
  const directory = children !== undefined;
  return {
    title: id.slice(id.lastIndexOf("/") + 1),
    media_content_id: id,
    media_class: directory ? "directory" : "video",
    media_content_type: directory ? "directory" : "video/mp4",
    can_expand: directory,
    can_play: !directory,
    thumbnail: null,
    children_media_class: null,
    ...(children === undefined ? {} : { children }),
  };
}

function recording(day: string, time: string, root = ROOT, nested = false): string {
  return `${dayFolder(day, root, nested)}/${time}.mp4`;
}

function fakeLibrary(roots = [ROOT], nested = false, zone = "UTC") {
  const hass = makeFakeHass();
  hass.config = { ...hass.config, time_zone: zone };
  const folders = new Map(roots.map((root) => [root, new Map([[FIRST, ["080000"]]])]));
  const days = folders.get(roots[0]!)!;
  const calls: string[] = [];
  const failures = new Set<string>();
  const incomplete = new Set<string>();
  let intercept: ((id: string, response: MediaSourceItem) => unknown) | undefined;
  hass.registerWs("media_source/browse_media", ({ media_content_id }) => {
    const id = String(media_content_id);
    calls.push(id);
    if (failures.has(id)) throw new Error("temporary browse failure");
    const root = roots.find((entry) => id === entry || id.startsWith(`${entry}/`));
    if (!root) throw new Error(`Unknown root for ${id}`);
    const paths = [...folders.get(root)!].map(
      ([day, times]) => [dayFolder(day, root, nested), times] as const
    );
    const exact = paths.find(([path]) => path === id);
    const children = exact
      ? exact[1].map((time) => item(`${id}/${time}.mp4`))
      : [
          ...new Set(
            paths
              .filter(([path]) => path.startsWith(`${id}/`))
              .map(([path]) => `${id}/${path.slice(id.length + 1).split("/")[0]}`)
          ),
        ].map((path) => item(path, []));
    const response = item(id, children);
    if (incomplete.has(id)) return { ...response, children: [], not_shown: 1 };
    return intercept ? intercept(id, response) : response;
  });
  return {
    hass,
    days,
    folders,
    roots,
    nested,
    calls,
    failures,
    incomplete,
    intercept: (handler: typeof intercept) => {
      intercept = handler;
    },
  };
}

const cards = new Set<PollingCard>();

function open(
  library: ReturnType<typeof fakeLibrary>,
  overrides: Partial<CameraGalleryCardConfig> = {}
): PollingCard {
  // The element is intentionally detached. Test lifecycle is driven by the
  // real poll start/stop methods, without Lit thumbnail or playback work.
  const card = document.createElement("camera-gallery-card") as PollingCard;
  card.config = {
    ...CONFIG,
    media_sources: library.roots,
    path_datetime_format: library.nested ? "YYYY/MM/DD/HHmmss.mp4" : CONFIG.path_datetime_format,
    ...overrides,
  };
  card._mediaClient.load(card.config);
  card._mediaClient.setHass(library.hass);
  cards.add(card);
  card._startMediaPoll();
  return card;
}

async function at(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(START + ms - Date.now());
}

async function coldStart() {
  const library = fakeLibrary();
  const card = open(library);
  await at(2);
  expect(library.calls).toEqual([ROOT, dayFolder(FIRST)]);
  expect(card._mediaClient.getIds()).toEqual([recording(FIRST, "080000")]);
  library.calls.length = 0;
  return { library, card, client: card._mediaClient };
}

function storageKey(prefix: "day" | "cal"): string {
  const key = Object.keys(localStorage).find((entry) => entry.startsWith(`cgc_ms${prefix}1_`));
  expect(key).toBeDefined();
  return key!;
}

function persisted(prefix: "day" | "cal") {
  return JSON.parse(localStorage.getItem(storageKey(prefix))!);
}

beforeAll(async () => {
  vi.stubGlobal("__VERSION__", "cache-refresh-test");
  await import("../card.js");
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.stubEnv("TZ", "UTC");
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  // Exercise the real deferred-write fallback across test environments.
  vi.stubGlobal("requestIdleCallback", undefined);
  localStorage.clear();
});

afterEach(() => {
  for (const card of cards) {
    card._stopMediaPoll();
    card.remove();
  }
  cards.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("generic Media Source refresh", () => {
  it("discovers an existing day's new clip by the next healthy foreground poll", async () => {
    const { library, client } = await coldStart();
    library.days.set(FIRST, ["080000", "081000"]);
    await at(POLL + 2);
    expect(client.getIds()).toContain(recording(FIRST, "081000"));
  });

  it("discovers a new day by the next healthy foreground poll", async () => {
    const { library, client } = await coldStart();
    library.days.set(NEXT, ["090000"]);
    await at(POLL + 2);
    expect(client.getDays()).toContain(NEXT);
    expect(client.getIds()).toContain(recording(NEXT, "090000"));
  });

  it("reports post-action changes independently of favorites and retains data on partial browse", async () => {
    const { library, client } = await coldStart();
    const src = recording(FIRST, "080000");
    const before = client.mutationSnapshot(FIRST);
    client.state.urlCache.set(src, "/signed-old");
    library.days.set(FIRST, ["090000"]);
    expect(await client.refreshAfterAction(src, FIRST, before)).toBe("changed");
    expect(client.state.urlCache.has(src)).toBe(false);
    const fresh = recording(FIRST, "090000");
    expect(await client.refreshAfterAction(fresh, FIRST, client.mutationSnapshot(FIRST))).toBe(
      "unchanged"
    );
    library.incomplete.add(dayFolder(FIRST));
    expect(await client.refreshAfterAction(fresh, FIRST, client.mutationSnapshot(FIRST))).toBe(
      "unverified"
    );
    expect(client.getIds()).toContain(fresh);
  });

  it("distinguishes a fully read empty leaf from an unvisited day", async () => {
    const { library, client } = await coldStart();
    library.days.set(FIRST, []);
    await client.refreshGeneric({ dayKeys: [FIRST] });
    expect(client.mutationSnapshot(FIRST)).toEqual([]);
    expect(client.mutationSnapshot("2021-02-03")).toBeUndefined();
    const before = client.mutationSnapshot(FIRST);
    library.days.set(FIRST, ["081000"]);
    expect(await client.refreshAfterAction(recording(FIRST, "081000"), FIRST, before)).toBe(
      "changed"
    );
  });

  it("shares a folder read while evaluating opposite predicates independently", async () => {
    const { client, library } = await coldStart();
    const scope = { roots: [ROOT], dayKeys: [FIRST] };
    const id = recording(FIRST, "080000");
    const results = await Promise.all([
      client.verifyGeneric(scope, (seen) => seen(id) === false),
      client.verifyGeneric(scope, (seen) => seen(id) === true),
    ]);
    expect(results).toEqual([false, true]);
    expect(library.calls.filter((path) => path === dayFolder(FIRST))).toHaveLength(1);
  });

  it("keeps a failed verification scope from vetoing a healthy root", async () => {
    const other = ROOT + "-other";
    const library = fakeLibrary([ROOT, other]);
    const client = open(library)._mediaClient;
    await at(2);
    library.incomplete.add(other);
    const results = await Promise.all([
      client.verifyGeneric(
        { roots: [other], dayKeys: [FIRST] },
        (seen) => seen(recording(FIRST, "080000", other)) === true
      ),
      client.verifyGeneric(
        { roots: [ROOT], dayKeys: [FIRST] },
        (seen) => seen(recording(FIRST, "080000")) === true
      ),
    ]);
    expect(results).toEqual([false, true]);
  });

  it.each(["no change", "remove", "unknown baseline", "lost response"])(
    "observes a refresh-enabled action on a cold historical date: %s",
    async (operation) => {
      const { card, library, client } = await coldStart();
      const date = "2021-02-03";
      const src = recording(date, "080000");
      library.days.set(date, ["080000"]);
      expect(client.mutationSnapshot(date)).toBeUndefined();
      if (operation === "unknown baseline") library.incomplete.add(ROOT);
      const view = card as any;
      view._hass = library.hass;
      view._selectedDay = FIRST;
      vi.spyOn(view, "_resolveItemMs").mockReturnValue(Date.parse(date + "T12:00:00Z"));
      const toast = vi.spyOn(view, "_showErrorToast").mockImplementation(() => {});
      const service = vi.spyOn(library.hass, "callService").mockImplementation(async () => {
        library.incomplete.clear();
        if (operation === "remove" || operation === "lost response") library.days.delete(date);
        if (operation === "lost response") throw new Error("connection lost");
      });
      const notifications: string[] = [];
      card.addEventListener("hass-notification", (event) =>
        notifications.push((event as CustomEvent).detail.message)
      );
      await view._runCustomThumbAction(
        { name: "Check", perform_action: "script.example", refresh_media: true },
        { src },
        ""
      );
      expect(service).toHaveBeenCalledTimes(1);
      expect(view._selectedDay).toBe(FIRST);
      if (operation === "lost response") {
        expect(toast).toHaveBeenCalledWith(
          "Check failed",
          expect.stringContaining("Media listing changed")
        );
      } else {
        const detail =
          operation === "unknown baseline"
            ? "could not be verified"
            : operation === "remove"
              ? "Media listing changed"
              : "No change observed";
        expect(notifications[0]).toContain(detail);
      }
    }
  );

  it("keeps default thumbnail dispatch independent of media refresh", async () => {
    const { card, library } = await coldStart();
    const view = card as any;
    const prepare = vi.spyOn(card._mediaClient, "beforeMediaAction");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const service = vi.spyOn(library.hass, "callService").mockRejectedValue("service unavailable");
    const toast = vi.spyOn(view, "_showErrorToast").mockImplementation(() => {});
    const action = { name: "Archive", perform_action: "script.example", confirmation: true };
    const clicked = { src: recording(FIRST, "080000") };
    view._hass = undefined;
    await view._runCustomThumbAction(action, clicked, "");
    view._hass = library.hass;
    await view._runCustomThumbAction({ ...action, perform_action: "" }, clicked, "");
    expect(confirm).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    await view._runCustomThumbAction(action, clicked, "");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(service).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith("Archive failed", "service unavailable");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("renders warm data immediately and still revalidates it promptly", async () => {
    const { library, card } = await coldStart();
    card._stopMediaPoll();
    library.days.set(FIRST, ["080000", "081000"]);
    const reloaded = open(library);
    expect(reloaded._mediaClient.getIds()).toContain(recording(FIRST, "080000"));
    await at(POLL + 4);
    expect(reloaded._mediaClient.getIds()).toContain(recording(FIRST, "081000"));
  });

  it("warms from the v3.4.0 localStorage shape and migrates after live validation", async () => {
    const { library, card } = await coldStart();
    const calendar = persisted("cal");
    const day = persisted("day");
    localStorage.setItem(
      storageKey("cal"),
      JSON.stringify({
        ts: calendar.ts,
        days: calendar.days,
        byDay: [[FIRST, [{ leafId: dayFolder(FIRST), leafName: FIRST, dayKey: FIRST }]]],
      })
    );
    localStorage.setItem(storageKey("day"), JSON.stringify({ ts: day.ts, items: day.items }));
    card._stopMediaPoll();
    library.days.set(FIRST, ["080000", "081000"]);
    const reloaded = open(library)._mediaClient;
    expect(reloaded.getIds()).toEqual([recording(FIRST, "080000")]);
    expect(library.calls).toEqual([]);
    await at(5);
    expect(reloaded.getIds()).toContain(recording(FIRST, "081000"));
    expect(persisted("cal").directories).toHaveLength(1);
    expect(persisted("day").leaves).toHaveLength(1);
  });

  it("keeps unpartitioned legacy data when only one of its roots responds", async () => {
    const other = `${ROOT}-other`;
    const library = fakeLibrary([ROOT, other]);
    const original = open(library);
    await at(2);
    const calendar = persisted("cal");
    const day = persisted("day");
    localStorage.setItem(
      storageKey("cal"),
      JSON.stringify({
        ts: calendar.ts,
        days: calendar.days,
        byDay: [
          [
            FIRST,
            library.roots.map((root) => ({
              leafId: dayFolder(FIRST, root),
              leafName: FIRST,
              dayKey: FIRST,
            })),
          ],
        ],
      })
    );
    localStorage.setItem(storageKey("day"), JSON.stringify({ ts: day.ts, items: day.items }));
    original._stopMediaPoll();
    library.days.set(FIRST, ["081000"]);
    library.failures.add(other);
    library.failures.add(dayFolder(FIRST, other));
    const reloaded = open(library)._mediaClient;
    await at(5);
    expect(reloaded.getIds()).toEqual(original._mediaClient.getIds());
    expect(persisted("day").ts).toBe(day.ts);

    library.failures.clear();
    await at(POLL + 5);
    expect(reloaded.getIds()).toEqual([
      recording(FIRST, "081000"),
      recording(FIRST, "080000", other),
    ]);
  });

  it("requests a current leaf snapshot during polling instead of renewing the cached one", async () => {
    const { library, client } = await coldStart();
    library.days.set(FIRST, ["081000"]);
    await at(POLL + 2);
    expect(library.calls).toEqual([ROOT, dayFolder(FIRST)]);
    expect(persisted("day").items.map((entry: { id: string }) => entry.id)).toEqual([
      recording(FIRST, "081000"),
    ]);
    expect(client.getIds()).toEqual([recording(FIRST, "081000")]);
  });

  it("removes the departed clip when the folder disappears and publishes its destination", async () => {
    const { library, client } = await coldStart();
    library.days.delete(FIRST);
    library.days.set(NEXT, ["080000"]);
    await at(POLL + 2);
    expect(client.getIds()).toEqual([recording(NEXT, "080000")]);
    expect(client.getDays()).toEqual([NEXT]);
  });

  it("retains the last good day when its revalidation fails", async () => {
    const { library, card } = await coldStart();
    const lastGoodDay = persisted("day");
    card._stopMediaPoll();
    await at(6 * MINUTE);
    library.failures.add(dayFolder(FIRST));
    const reloaded = open(library);
    await at(6 * MINUTE + POLL + 2);
    expect(library.calls).toContain(dayFolder(FIRST));
    expect(reloaded._mediaClient.getDays()).toEqual([FIRST]);
    expect(reloaded._mediaClient.getIds()).toEqual([recording(FIRST, "080000")]);
    expect(persisted("day").items).toEqual(lastGoodDay.items);
    expect(persisted("day").ts).toBe(lastGoodDay.ts);
  });

  it("keeps an empty directory discoverable and only shows it after a successful nonempty browse", async () => {
    const library = fakeLibrary();
    library.days.set(NEXT, []);
    const client = open(library)._mediaClient;
    await at(2);
    expect(client.getDays()).toEqual([FIRST]);
    library.days.set(NEXT, ["090000"]);
    await at(POLL + 2);
    expect(client.getDays()).toEqual([NEXT, FIRST]);
    library.days.set(NEXT, []);
    await at(2 * POLL + 2);
    expect(client.getDays()).toEqual([FIRST]);
    expect(client.getIds()).toEqual([recording(FIRST, "080000")]);
  });

  it("preserves incomplete branches and accepts a complete empty leaf independently", async () => {
    const other = `${ROOT}-other`;
    const library = fakeLibrary([ROOT, other]);
    library.folders.get(other)!.set(FIRST, ["070000"]);
    const client = open(library, { source_mode: "combined" })._mediaClient;
    await at(2);
    expect(client.getIds()).toEqual([
      recording(FIRST, "080000"),
      recording(FIRST, "070000", other),
    ]);
    const original = persisted("day").leaves;

    library.incomplete.add(ROOT);
    library.incomplete.add(dayFolder(FIRST));
    library.folders.get(other)!.set(FIRST, []);
    await at(POLL + 2);
    expect(client.getDays()).toEqual([FIRST]);
    expect(client.getIds()).toEqual([recording(FIRST, "080000")]);
    const stored = new Map<string, { ts: number }>(persisted("day").leaves);
    expect(stored.get(dayFolder(FIRST))?.ts).toBe(
      new Map<string, { ts: number }>(original).get(dayFolder(FIRST))?.ts
    );
    expect(stored.get(dayFolder(FIRST, other))?.ts).toBe(START + POLL);

    library.incomplete.clear();
    library.days.delete(FIRST);
    await at(2 * POLL + 2);
    expect(client.getIds()).toEqual([]);
    expect(client.getDays()).toEqual([]);
  });

  it("does not turn missing children into an authoritative empty listing", async () => {
    const { library, client } = await coldStart();
    library.intercept((id, node) => (id === dayFolder(FIRST) ? { title: node.title } : node));
    await at(POLL + 2);
    expect(client.getDays()).toEqual([FIRST]);
    expect(client.getIds()).toEqual([recording(FIRST, "080000")]);
  });

  it("retains data on a browse timeout and retries on the next poll", async () => {
    const { library, client } = await coldStart();
    library.intercept((id, node) => (id === dayFolder(FIRST) ? new Promise(() => {}) : node));
    await at(POLL + DEFAULT_BROWSE_TIMEOUT_MS + 2);
    expect(client.getDays()).toEqual([FIRST]);
    expect(client.getIds()).toEqual([recording(FIRST, "080000")]);
    library.intercept(undefined);
    library.days.set(FIRST, ["080000", "081000"]);
    await at(2 * POLL + 2);
    expect(client.getIds()).toContain(recording(FIRST, "081000"));
  });

  it("pauses hidden polling and revalidates once on visibility resume", async () => {
    const { library, card, client } = await coldStart();
    vi.mocked(Object.getOwnPropertyDescriptor(document, "hidden")!.get!).mockReturnValue(true);
    card._onMediaVisibilityChange();
    library.days.set(FIRST, ["080000", "081000"]);
    await at(4 * POLL);
    expect(library.calls).toEqual([]);
    vi.mocked(Object.getOwnPropertyDescriptor(document, "hidden")!.get!).mockReturnValue(false);
    card._onMediaVisibilityChange();
    await at(4 * POLL + 2);
    expect(library.calls).toEqual([ROOT, dayFolder(FIRST)]);
    expect(client.getIds()).toContain(recording(FIRST, "081000"));
  });

  it("coalesces polls and fences an older browse before a scoped post-mutation refresh", async () => {
    const { library, card, client } = await coldStart();
    card._stopMediaPoll();
    let release: (() => void) | undefined;
    library.intercept((id, response) =>
      id === dayFolder(FIRST)
        ? new Promise((resolve) => {
            release = () => resolve(response);
          })
        : response
    );
    const polling = client.ensureLoaded(FIRST);
    await at(5);
    expect(library.calls).toEqual([ROOT, dayFolder(FIRST)]);
    const duplicate = client.ensureLoaded(FIRST);
    library.intercept(undefined);
    library.days.set(FIRST, ["081000"]);
    const changed = client.refreshGeneric({ roots: [ROOT], dayKeys: [FIRST] });
    await at(8);
    expect(library.calls).toHaveLength(2);
    expect(client.getIds()).toEqual([recording(FIRST, "080000")]);
    release!();
    await Promise.all([polling, duplicate, changed]);
    expect(library.calls).toEqual([ROOT, dayFolder(FIRST), ROOT, dayFolder(FIRST)]);
    expect(client.getIds()).toEqual([recording(FIRST, "081000")]);
  });

  it("revalidates a flat listing once per configured root and retains a failed root", async () => {
    const roots = [ROOT, `${ROOT}-flat`];
    const library = fakeLibrary(roots);
    const flat = new Map([
      [ROOT, ["2026-11-29_080000"]],
      [roots[1]!, ["2026-11-29_090000"]],
    ]);
    library.intercept((id) =>
      item(
        id,
        flat.get(id)!.map((title) => item(`${id}/${title}.mp4`))
      )
    );
    const client = open(library, { path_datetime_format: "YYYY-MM-DD_HHmmss.mp4" })._mediaClient;
    await at(2);
    expect(library.calls).toEqual(roots);
    library.calls.length = 0;
    library.failures.add(ROOT);
    flat.set(roots[1]!, []);
    await at(POLL + 2);
    expect(library.calls).toEqual(roots);
    expect(client.getIds()).toEqual([`${ROOT}/2026-11-29_080000.mp4`]);
  });

  it("discards provisional folder removals when an in-flight batch is superseded", async () => {
    const other = `${ROOT}-other`;
    const library = fakeLibrary([ROOT, other]);
    const card = open(library);
    const client = card._mediaClient;
    await at(2);
    card._stopMediaPoll();
    library.days.delete(FIRST);
    let release: (() => void) | undefined;
    library.intercept((id, response) =>
      id === dayFolder(FIRST, other)
        ? new Promise((resolve) => {
            release = () => resolve(response);
          })
        : response
    );
    const polling = client.ensureLoaded(FIRST);
    await at(6);
    expect(release).toBeDefined();

    library.intercept(undefined);
    library.failures.add(ROOT);
    library.failures.add(dayFolder(FIRST));
    const invalidated = client.refreshGeneric({ roots: [ROOT], dayKeys: [FIRST] });
    release!();
    await Promise.all([polling, invalidated]);
    expect(client.getIds()).toContain(recording(FIRST, "080000"));
    const leaves = new Map(persisted("day").leaves);
    expect(leaves.has(dayFolder(FIRST))).toBe(true);
  });
});

describe("recorded browse request budgets", () => {
  const root2 = `${ROOT}-other`;
  const roots = [ROOT, root2];
  const archives = ["2023-06-08", "2024-03-04", "2024-06-10", "2026-05-11"];

  it.each([
    { nested: false, cold: 6, steady: 6, scoped: 2, historical: 8 },
    { nested: true, cold: 22, steady: 10, scoped: 4, historical: 16 },
  ])(
    "checks two roots with daily folders (nested=$nested)",
    async ({ nested, cold, steady, scoped, historical }) => {
      const library = fakeLibrary(roots, nested);
      for (const root of roots) {
        const folders = library.folders.get(root)!;
        folders.set(NEXT, ["090000"]);
        for (const day of archives) folders.set(day, ["060000"]);
      }
      const card = open(library);
      const client = card._mediaClient;
      await at(2);
      expect(library.calls).toHaveLength(cold);
      expect(new Set(library.calls).size).toBe(cold);

      library.calls.length = 0;
      await at(POLL + 2);
      const expected = roots.flatMap((root) => [
        root,
        ...(nested ? [`${root}/2026`, `${root}/2026/11`] : []),
        dayFolder(FIRST, root, nested),
        dayFolder(NEXT, root, nested),
      ]);
      expect(library.calls).toHaveLength(steady);
      expect([...library.calls].sort()).toEqual(expected.sort());

      library.calls.length = 0;
      await client.refreshGeneric({ roots: [root2], dayKeys: [archives[0]!] });
      expect(library.calls).toHaveLength(scoped);
      expect(library.calls).toEqual([
        root2,
        ...(nested ? [`${root2}/2023`, `${root2}/2023/06`] : []),
        dayFolder(archives[0]!, root2, nested),
      ]);

      card._selectedDay = archives[0]!;
      library.calls.length = 0;
      await at(2 * POLL + 2);
      expect(library.calls).toHaveLength(historical);
      expect(new Set(library.calls).size).toBe(historical);
      for (const root of roots)
        expect(library.calls).toContain(dayFolder(archives[0]!, root, nested));

      card._stopMediaPoll();
      library.calls.length = 0;
      const reloaded = open(library)._mediaClient;
      expect(reloaded.getIds()).toContain(recording(NEXT, "090000", ROOT, nested));
      expect(library.calls).toEqual([]);
      await at(2 * POLL + 5);
      expect([...library.calls].sort()).toEqual(expected.sort());
    }
  );

  it.each([
    ["ordinary midnight", "2026-11-15T09:59:50Z", "2026-11-15", "2026-11-16", 10],
    ["month rollover", "2026-11-30T09:59:50Z", "2026-11-30", "2026-12-01", 12],
    ["year rollover", "2026-12-31T09:59:50Z", "2026-12-31", "2027-01-01", 14],
  ])(
    "handles %s at Home Assistant midnight in UTC+14",
    async (_label, instant, yesterday, today, count) => {
      vi.setSystemTime(new Date(instant));
      expect(new Date().getTimezoneOffset()).toBe(0);
      const library = fakeLibrary(roots, true, "Pacific/Kiritimati");
      for (const root of roots) {
        const folders = library.folders.get(root)!;
        folders.clear();
        folders.set(yesterday, ["235959"]);
        for (const day of archives) folders.set(day, ["060000"]);
      }
      const client = open(library)._mediaClient;
      await vi.advanceTimersByTimeAsync(2);
      for (const root of roots) library.folders.get(root)!.set(today, ["000010"]);
      library.calls.length = 0;
      await vi.advanceTimersByTimeAsync(POLL);

      expect(new Date().toISOString().slice(0, 10)).toBe(yesterday);
      expect(library.calls).toHaveLength(count);
      expect(new Set(library.calls).size).toBe(count);
      for (const root of roots) {
        expect(library.calls).toContain(dayFolder(today, root, true));
        expect(library.calls).toContain(dayFolder(yesterday, root, true));
        expect(client.getIds()).toContain(recording(today, "000010", root, true));
      }
      expect(library.calls.some((id) => id.includes("/2023") || id.includes("/2024"))).toBe(false);
      expect(client.getDays().slice(0, 2)).toEqual([today, yesterday]);
    }
  );

  it("keeps the prior local date in the rollover window after a DST-shortened day", async () => {
    vi.setSystemTime(new Date("2026-03-09T03:59:50Z"));
    const library = fakeLibrary([ROOT], true, "America/New_York");
    library.days.clear();
    library.days.set("2026-03-08", ["235500"]);
    const client = open(library)._mediaClient;
    await vi.advanceTimersByTimeAsync(2);
    library.days.set("2026-03-09", ["000010"]);
    library.calls.length = 0;
    await vi.advanceTimersByTimeAsync(POLL);
    expect(library.calls).toHaveLength(5);
    expect(library.calls).toContain(dayFolder("2026-03-08", ROOT, true));
    expect(library.calls).toContain(dayFolder("2026-03-09", ROOT, true));
    expect(client.getDays()).toEqual(["2026-03-09", "2026-03-08"]);
  });

  it("finds a historical backfill by walking one additional archive branch at a time", async () => {
    const library = fakeLibrary([ROOT], true);
    const client = open(library)._mediaClient;
    await at(2);
    library.days.set("2021-01-03", ["064500"]);
    await at(POLL + 2);
    expect(client.getDays()).not.toContain("2021-01-03");
    library.calls.length = 0;
    await at(15 * MINUTE + 2);
    expect(library.calls).toContain(`${ROOT}/2021`);
    expect(library.calls).not.toContain(`${ROOT}/2021/01`);
    library.calls.length = 0;
    await at(30 * MINUTE + 2);
    expect(library.calls).toContain(`${ROOT}/2021/01`);
    expect(library.calls).not.toContain(dayFolder("2021-01-03", ROOT, true));
    expect(client.getDays()).toContain("2021-01-03");
    library.calls.length = 0;
    await client.ensureDayLoaded("2021-01-03");
    expect(library.calls).toEqual([
      ROOT,
      `${ROOT}/2021`,
      `${ROOT}/2021/01`,
      dayFolder("2021-01-03", ROOT, true),
    ]);
  });
});

describe("gallery selection during background refresh", () => {
  function connectedGallery(library: ReturnType<typeof fakeLibrary>, cap: number) {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    library.hass.registerWs("media_source/resolve_media", ({ media_content_id }) => ({
      url: `/media/${String(media_content_id).split("/").slice(-2).join("/")}`,
    }));
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const card = document.createElement("camera-gallery-card") as PollingCard;
    cards.add(card);
    card.setConfig({
      ...CONFIG,
      type: "custom:camera-gallery-card",
      max_media: cap,
      autoplay: false,
      capture_video_thumbnails: false,
    });
    card.hass = library.hass;
    document.body.append(card);
    return card;
  }

  it.each([1, 20])(
    "preserves the real preview element and time when adding clips (max_media=%d)",
    async (cap) => {
      const library = fakeLibrary();
      const card = connectedGallery(library, cap);
      await at(10);
      await card.updateComplete;
      const video = card._previewVideoEl!;
      expect(video).toBeInstanceOf(HTMLVideoElement);
      expect(video.getAttribute("src")).toBe(`/media/${FIRST}/080000.mp4`);
      video.currentTime = 17.5;
      video.dispatchEvent(new Event("play"));
      const load = vi.mocked(HTMLMediaElement.prototype.load);
      load.mockClear();

      library.days.set(FIRST, ["080000", "081000"]);
      await at(POLL + 10);
      await card.updateComplete;
      expect(card._previewVideoEl).toBe(video);
      expect(video.getAttribute("src")).toBe(`/media/${FIRST}/080000.mp4`);
      expect(video.currentTime).toBe(17.5);
      expect(load).not.toHaveBeenCalled();
      expect(card._selectedIndex).toBe(cap === 1 ? 0 : 1);

      library.days.set(NEXT, ["090000"]);
      await at(2 * POLL + 10);
      await card.updateComplete;
      expect(card._selectedDay).toBeUndefined();
      expect(card._previewVideoEl).toBe(video);
      expect(video.currentTime).toBe(17.5);
      expect(load).not.toHaveBeenCalled();
    }
  );

  it("clears a removed preview without changing the explicit day or opening its replacement", async () => {
    const library = fakeLibrary();
    const card = connectedGallery(library, 20);
    card._selectedDay = FIRST;
    await at(10);
    await card.updateComplete;
    expect(card._previewVideoEl?.getAttribute("src")).toBe(`/media/${FIRST}/080000.mp4`);
    library.days.set(FIRST, ["081000"]);
    await at(POLL + 10);
    await card.updateComplete;
    expect(card._previewVideoEl).toBeNull();
    expect(card._selectedDay).toBe(FIRST);
    const thumb = card.shadowRoot?.querySelector<HTMLElement>(".tthumb");
    expect(thumb).toBeTruthy();
    thumb!.click();
    await at(POLL + 20);
    await card.updateComplete;
    expect(card._previewVideoEl?.getAttribute("src")).toBe(`/media/${FIRST}/081000.mp4`);
  });
});
