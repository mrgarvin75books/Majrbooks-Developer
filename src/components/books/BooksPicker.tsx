import { Building2, Loader2, UserRound } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useBooks } from "@/contexts/BooksContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { booksKey } from "@/lib/books";

/** Chooses whose books an accounting screen shows: the firm's or a client's. */
export function BooksPicker({ className }: { className?: string }) {
  const { list, selected, select, loading, canKeepBooks } = useBooks();
  const { toast } = useToast();
  const firm = list.filter((e) => e.kind === "firm");
  const clients = list.filter((e) => e.kind === "client");

  const onChange = async (key: string) => {
    const entry = list.find((e) => booksKey(e) === key);
    if (!entry) return;
    try {
      await select(entry);
    } catch (err) {
      toast({ title: "Couldn't open these books", description: ledgerErrorMessage(err), variant: "destructive" });
    }
  };

  return (
    <div className={`flex items-center gap-2 ${className ?? ""}`}>
      <span className="text-sm text-muted-foreground whitespace-nowrap">Books</span>
      <Select value={selected ? booksKey(selected) : undefined} onValueChange={onChange} disabled={list.length === 0}>
        <SelectTrigger className="w-[280px]" aria-label="Choose books">
          <SelectValue placeholder={loading ? "Loading…" : "Choose books"} />
        </SelectTrigger>
        <SelectContent>
          {firm.length > 0 && (
            <SelectGroup>
              <SelectLabel>Firm</SelectLabel>
              {firm.map((e) => (
                <SelectItem key={booksKey(e)} value={booksKey(e)}>
                  <span className="flex items-center gap-2"><Building2 className="h-3.5 w-3.5" />{e.name}</span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          {firm.length > 0 && clients.length > 0 && <SelectSeparator />}
          {clients.length > 0 && (
            <SelectGroup>
              <SelectLabel>Clients</SelectLabel>
              {clients.map((e) => (
                <SelectItem key={booksKey(e)} value={booksKey(e)}>
                  <span className="flex items-center gap-2">
                    <UserRound className="h-3.5 w-3.5" />
                    {e.name}
                    {e.client_number && <span className="text-muted-foreground">#{e.client_number}</span>}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Opening books" />}
      {selected && !canKeepBooks && !loading && <Badge variant="secondary">View only</Badge>}
    </div>
  );
}

/** Shown when the books functions aren't installed or the list couldn't load. */
export function BooksUnavailable() {
  const { error } = useBooks();
  if (!error) return null;
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {error === "missing"
          ? "Client books need the database update 20261217100000_client_books.sql. Ask your administrator to install it."
          : "Your books couldn't be loaded. Refresh the page to try again."}
      </AlertDescription>
    </Alert>
  );
}
