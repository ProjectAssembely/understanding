// The visited trail: places the person has already opened, kept per repo in this browser,
// so the map can show them a little fainter and the unread parts stand out.
const storeKey = (repo: string) => `understanding.visited.${repo}`;
export const VISITED_MAX = 400;

export function loadVisited(repo: string): string[] {
  try {
    const raw = localStorage.getItem(storeKey(repo));
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Adds an id (most recent last), keeping at most VISITED_MAX. Returns the same list if nothing changed. */
export function addVisited(list: string[], id: string): string[] {
  if (list[list.length - 1] === id) return list;
  const next = list.filter((x) => x !== id);
  next.push(id);
  return next.length > VISITED_MAX ? next.slice(next.length - VISITED_MAX) : next;
}

export function saveVisited(repo: string, ids: string[]): void {
  try {
    if (ids.length) localStorage.setItem(storeKey(repo), JSON.stringify(ids));
    else localStorage.removeItem(storeKey(repo));
  } catch {
    /* private mode or full: the trail lives for this visit only */
  }
}
