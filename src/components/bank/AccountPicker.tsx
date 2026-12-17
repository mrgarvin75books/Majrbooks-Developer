import { useMemo, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ACCOUNT_CLASSES, sortAccounts } from "@/lib/books";
import { cn } from "@/lib/utils";

export interface PickerAccount {
  id: string;
  name: string;
  account_number: string | null;
  account_class: string | null;
  is_bank_account: boolean;
  is_active: boolean;
}

interface Props {
  accounts: PickerAccount[];
  value: string | null;
  onChange: (id: string | null) => void;
  placeholder?: string;
  /** An account that can't be chosen (the line's own bank account). */
  excludeId?: string | null;
  /** Only bank and card accounts. */
  bankOnly?: boolean;
  disabled?: boolean;
  allowClear?: boolean;
  className?: string;
  "aria-label"?: string;
}

export const accountLabel = (a: Pick<PickerAccount, "name" | "account_number"> | undefined | null) =>
  a ? (a.account_number ? `${a.account_number} · ${a.name}` : a.name) : "";

/** Searchable chart-of-accounts picker, grouped by class. Inactive accounts are left out. */
export function AccountPicker({
  accounts, value, onChange, placeholder = "Choose a category", excludeId, bankOnly, disabled, allowClear, className, ...rest
}: Props) {
  const [open, setOpen] = useState(false);
  const selected = accounts.find((a) => a.id === value);
  const groups = useMemo(() => {
    const usable = sortAccounts(accounts.filter((a) => a.is_active && a.id !== excludeId && (!bankOnly || a.is_bank_account)));
    return ACCOUNT_CLASSES.map((c) => ({ label: c.plural, items: usable.filter((a) => a.account_class === c.value) }))
      .filter((g) => g.items.length);
  }, [accounts, excludeId, bankOnly]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline" role="combobox" aria-expanded={open} disabled={disabled}
          aria-label={rest["aria-label"] ?? placeholder}
          className={cn("w-full justify-between font-normal", !selected && "text-muted-foreground", className)}
        >
          <span className="truncate">{selected ? accountLabel(selected) : placeholder}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[320px] p-0" align="start">
        <Command filter={(v, search) => (v.toLowerCase().includes(search.toLowerCase()) ? 1 : 0)}>
          <CommandInput placeholder="Search accounts…" />
          <CommandList className="max-h-72">
            <CommandEmpty>No account found.</CommandEmpty>
            {allowClear && value && (
              <CommandGroup>
                <CommandItem value="__clear__ none" onSelect={() => { onChange(null); setOpen(false); }}>No category</CommandItem>
              </CommandGroup>
            )}
            {groups.map((g) => (
              <CommandGroup key={g.label} heading={g.label}>
                {g.items.map((a) => (
                  <CommandItem key={a.id} value={`${accountLabel(a)} ${a.id}`} onSelect={() => { onChange(a.id); setOpen(false); }}>
                    <Check className={cn("mr-2 h-4 w-4", a.id === value ? "opacity-100" : "opacity-0")} />
                    <span className="truncate">{accountLabel(a)}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
