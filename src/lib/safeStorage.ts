// Session storage that never crashes the app.
//
// The Supabase client keeps the session in localStorage. Inside a third-party
// iframe (MAJR Books embedded in MAJR Pro), some browsers make localStorage
// throw: Safari with "Block All Cookies", Lockdown Mode, some private modes
// and enterprise policies. Touching it at start-up would give a blank page.
//
// When localStorage works this behaves exactly like it. When it doesn't, the
// session is kept in memory for the life of the page; an embedded MAJR Books
// signs in again through MAJR Pro each time it is opened, so that is enough.

type SyncStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function probeLocalStorage(): Storage | null {
  try {
    const ls = window.localStorage;
    const key = "__majr_storage_probe__";
    ls.setItem(key, "1");
    ls.removeItem(key);
    return ls;
  } catch {
    return null;
  }
}

const memory = new Map<string, string>();
const memoryStorage: SyncStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key)! : null),
  setItem: (key, value) => void memory.set(key, String(value)),
  removeItem: (key) => void memory.delete(key),
};

const local = typeof window !== "undefined" ? probeLocalStorage() : null;

/** "local" when the browser lets us use localStorage, otherwise "memory". */
export const sessionStorageMode: "local" | "memory" = local ? "local" : "memory";

export const safeStorage: SyncStorage = local
  ? {
      // Re-guard each call: storage can be revoked while the page is open.
      getItem: (key) => {
        try { return local.getItem(key); } catch { return memoryStorage.getItem(key); }
      },
      setItem: (key, value) => {
        try { local.setItem(key, value); } catch { memoryStorage.setItem(key, value); }
      },
      removeItem: (key) => {
        try { local.removeItem(key); } catch { /* ignore */ }
        memoryStorage.removeItem(key);
      },
    }
  : memoryStorage;

/** True when this page is running inside another site's frame. */
export function isEmbedded(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true; // cross-origin access to window.top throws: we are framed
  }
}
