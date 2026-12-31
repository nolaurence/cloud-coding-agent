export interface RememberedTimelinePosition {
  readonly atEnd: boolean;
  readonly scrollOffset: number;
  readonly expandedTurnIds: readonly string[];
  readonly expandedGroupIds: readonly string[];
  readonly updatedAt: number;
}

const STORAGE_KEY = "cca:timeline-positions:v1";
const MAX_ENTRIES = 80;

const memoryStore = new Map<string, RememberedTimelinePosition>();
let hydrated = false;

function hydrateFromStorage() {
  if (hydrated) return;
  hydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Partial<RememberedTimelinePosition>;
      if (typeof record.atEnd !== "boolean" || typeof record.scrollOffset !== "number") continue;
      memoryStore.set(key, {
        atEnd: record.atEnd,
        scrollOffset: Math.max(0, record.scrollOffset),
        expandedTurnIds: Array.isArray(record.expandedTurnIds)
          ? record.expandedTurnIds.filter((item): item is string => typeof item === "string")
          : [],
        expandedGroupIds: Array.isArray(record.expandedGroupIds)
          ? record.expandedGroupIds.filter((item): item is string => typeof item === "string")
          : [],
        updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : Date.now(),
      });
    }
  } catch {
    // Ignore storage read failures in restricted contexts.
  }
}

function persistToStorage() {
  if (typeof window === "undefined") return;
  try {
    if (memoryStore.size > MAX_ENTRIES) {
      const sorted = [...memoryStore.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      memoryStore.clear();
      for (const [key, value] of sorted.slice(0, MAX_ENTRIES)) {
        memoryStore.set(key, value);
      }
    }
    const payload = Object.fromEntries(memoryStore.entries());
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or storage errors.
  }
}

export function readTimelinePosition(threadId: string): RememberedTimelinePosition | undefined {
  hydrateFromStorage();
  return memoryStore.get(threadId);
}

export function rememberTimelinePosition(
  threadId: string,
  patch: Partial<Omit<RememberedTimelinePosition, "updatedAt">>,
): RememberedTimelinePosition {
  hydrateFromStorage();
  const previous = memoryStore.get(threadId);
  const next: RememberedTimelinePosition = {
    atEnd: patch.atEnd ?? previous?.atEnd ?? true,
    scrollOffset: Math.max(0, patch.scrollOffset ?? previous?.scrollOffset ?? 0),
    expandedTurnIds: patch.expandedTurnIds ?? previous?.expandedTurnIds ?? [],
    expandedGroupIds: patch.expandedGroupIds ?? previous?.expandedGroupIds ?? [],
    updatedAt: Date.now(),
  };
  memoryStore.set(threadId, next);
  persistToStorage();
  return next;
}

export function clearTimelinePositionsForTest() {
  memoryStore.clear();
  hydrated = true;
}
