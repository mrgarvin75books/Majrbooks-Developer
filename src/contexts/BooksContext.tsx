import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { safeStorage } from "@/lib/safeStorage";
import { booksKey, canKeepBooksRole, type BooksEntry } from "@/lib/books";

/**
 * Which set of books an accounting screen is working in: the firm's own
 * books, or one bookkeeping client's books. The list and every permission
 * come from the database (list_my_books); the choice is remembered per user
 * on this device. Client books are created the first time they are opened.
 */
interface BooksContextValue {
  /** Every set of books the user may open (firm books first). */
  list: BooksEntry[];
  /** The chosen books once they exist (business_id is set). */
  books: (BooksEntry & { business_id: string }) | null;
  /** The chosen entry, even while its books are being created. */
  selected: BooksEntry | null;
  canKeepBooks: boolean;
  loading: boolean;
  /** "missing" when the database update for client books isn't installed yet. */
  error: "missing" | "failed" | null;
  select: (entry: BooksEntry) => Promise<void>;
  /** Opens a client's books by client id (e.g. from the client page). */
  selectClient: (clientId: string) => Promise<void>;
  /** Reloads the list (e.g. after the lock date changes). */
  refresh: () => Promise<void>;
}

const BooksContext = createContext<BooksContextValue | null>(null);

const storageKey = (userId: string) => `majr.books.${userId}`;

export function BooksProvider({ children }: { children: ReactNode }) {
  const { user, isClient } = useAuth();
  const queryClient = useQueryClient();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    setSelectedKey(user ? safeStorage.getItem(storageKey(user.id)) : null);
  }, [user]);

  const query = useQuery({
    queryKey: ["my-books", user?.id],
    enabled: !!user && !isClient,
    staleTime: 60_000,
    retry: (count, err) => !isMissingFunction(err) && count < 2,
    queryFn: async (): Promise<BooksEntry[]> => {
      const { data, error } = await supabase.rpc("list_my_books");
      if (error) throw error;
      return (data ?? []) as BooksEntry[];
    },
  });
  const list = useMemo(() => query.data ?? [], [query.data]);
  const { refetch } = query;

  const selected = useMemo(
    () => list.find((e) => booksKey(e) === selectedKey) ?? list[0] ?? null,
    [list, selectedKey],
  );

  const remember = useCallback((key: string) => {
    setSelectedKey(key);
    if (user) safeStorage.setItem(storageKey(user.id), key);
  }, [user]);

  const select = useCallback(async (entry: BooksEntry) => {
    remember(booksKey(entry));
    if (entry.kind === "client" && !entry.business_id && entry.client_id) {
      setOpening(true);
      try {
        const { error } = await supabase.rpc("ensure_client_books", { p_client_id: entry.client_id });
        if (error) throw error;
        await queryClient.invalidateQueries({ queryKey: ["my-books", user?.id] });
      } finally {
        setOpening(false);
      }
    }
  }, [queryClient, remember, user?.id]);

  const selectClient = useCallback(async (clientId: string) => {
    const entry = list.find((e) => e.client_id === clientId);
    if (entry) await select(entry);
  }, [list, select]);

  // Books chosen earlier that were never created (e.g. chosen on another
  // device): create them now so the screen can load.
  useEffect(() => {
    if (selected && selected.kind === "client" && !selected.business_id && !opening && selected.client_id) {
      void select(selected).catch(() => undefined);
    }
  }, [selected, opening, select]);

  const value = useMemo<BooksContextValue>(() => ({
    list,
    selected,
    books: selected?.business_id ? (selected as BooksEntry & { business_id: string }) : null,
    canKeepBooks: canKeepBooksRole(selected?.role),
    loading: query.isLoading || opening,
    error: query.error ? (isMissingFunction(query.error) ? "missing" : "failed") : null,
    select,
    selectClient,
    refresh: async () => { await refetch(); },
  }), [list, selected, query.isLoading, query.error, opening, select, selectClient, refetch]);

  return <BooksContext.Provider value={value}>{children}</BooksContext.Provider>;
}

export function useBooks(): BooksContextValue {
  const ctx = useContext(BooksContext);
  if (!ctx) throw new Error("useBooks must be used inside <BooksProvider>");
  return ctx;
}

function isMissingFunction(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "PGRST202" || e?.code === "42883" || /could not find the function/i.test(e?.message ?? "");
}
