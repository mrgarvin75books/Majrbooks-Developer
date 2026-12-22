import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { CLIENT_TYPES } from "@/hooks/useFirm";
import { ledgerErrorMessage, useCurrentBusiness } from "@/hooks/useCurrentBusiness";

const BUSINESS_TYPES = CLIENT_TYPES.filter((t) => t !== "Individual");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

interface FormState {
  business_name: string; business_address: string; business_city: string; business_state: string; business_zip: string;
  business_phone: string; ein: string; business_type: string; fiscal_month: string; accounting_method: string;
}

/**
 * The company profile: the same profile fields as Settings, plus the books'
 * business type, fiscal year and accounting method. `booksOnly` leaves out
 * the fields the Settings page already has.
 */
export function CompanyProfileForm({ booksOnly = false, onSaved }: { booksOnly?: boolean; onSaved?: () => void }) {
  const { user, firm } = useAuth();
  const { business, isLoading: businessLoading } = useCurrentBusiness();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const isOwner = firm?.isOwner ?? true;

  const query = useQuery({
    queryKey: ["company-profile", user?.id, business?.business_id],
    enabled: !!user && !!business && isOwner,
    // The form owns the values while it is open; don't refetch under someone typing.
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async (): Promise<FormState> => {
      const [profile, books] = await Promise.all([
        supabase.from("profiles")
          .select("business_name, business_address, business_city, business_state, business_zip, business_phone, ein")
          .eq("id", user!.id).single(),
        supabase.from("businesses").select("business_type, fiscal_year_start_month, accounting_method")
          .eq("id", business!.business_id).single(),
      ]);
      if (profile.error) throw profile.error;
      if (books.error) throw books.error;
      const p = profile.data;
      return {
        business_name: p.business_name ?? "", business_address: p.business_address ?? "", business_city: p.business_city ?? "",
        business_state: p.business_state ?? "", business_zip: p.business_zip ?? "", business_phone: p.business_phone ?? "",
        ein: p.ein ?? "", business_type: books.data.business_type ?? "",
        fiscal_month: String(books.data.fiscal_year_start_month), accounting_method: books.data.accounting_method,
      };
    },
  });
  useEffect(() => { if (query.data) setForm(query.data); }, [query.data]);

  if (!isOwner) {
    return (
      <p className="rounded-lg border bg-muted/40 p-4 text-sm text-muted-foreground">
        The company profile belongs to {firm?.name ?? "your firm"}'s main account
        {firm?.ownerEmail ? <> ({firm.ownerEmail})</> : null}. This step completes for you once it has been saved there.
      </p>
    );
  }
  if (query.error || (!businessLoading && !business)) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm">
        <span>The company profile couldn't be loaded.</span>
        <Button size="sm" variant="outline" onClick={() => {
          void queryClient.invalidateQueries({ queryKey: ["current-business"] });
          void query.refetch();
        }}>Try again</Button>
      </div>
    );
  }
  if (!form) return <Skeleton className={booksOnly ? "h-28 w-full" : "h-80 w-full"} />;

  const set = (key: keyof FormState) => (value: string) => {
    setForm({ ...form, [key]: value });
    setMissing((m) => m.filter((k) => k !== key));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const required: (keyof FormState)[] = booksOnly ? ["business_type"]
      : ["business_name", "business_address", "business_city", "business_state", "business_zip", "business_phone", "business_type"];
    const empty = required.filter((k) => !form[k].trim());
    setMissing(empty);
    if (empty.length) {
      document.getElementById(`cp-${empty[0]}`)?.focus();
      return;
    }
    setSaving(true);
    try {
      const { error } = await supabase.rpc("save_company_profile", {
        ...(booksOnly ? {} : {
          p_business_name: form.business_name, p_address: form.business_address, p_city: form.business_city,
          p_state: form.business_state, p_zip: form.business_zip, p_phone: form.business_phone, p_ein: form.ein,
        }),
        p_business_type: form.business_type,
        p_fiscal_year_start_month: Number(form.fiscal_month),
        p_accounting_method: form.accounting_method,
      });
      if (error) throw error;
      toast({ title: "Company profile saved" });
      // Everything that shows the books' name, basis or fiscal year.
      for (const key of ["current-business", "report-context", "my-books"]) void queryClient.invalidateQueries({ queryKey: [key] });
      onSaved?.();
    } catch (err) {
      toast({ title: "The company profile wasn't saved", description: ledgerErrorMessage(err), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const field = (key: keyof FormState, label: string, props: React.ComponentProps<typeof Input> = {}, className = "") => (
    <div className={`space-y-1.5 ${className}`}>
      <Label htmlFor={`cp-${key}`}>{label}</Label>
      <Input id={`cp-${key}`} value={form[key]} onChange={(e) => set(key)(e.target.value)} aria-invalid={missing.includes(key)}
        aria-describedby={missing.includes(key) ? `cp-${key}-error` : undefined}
        className={missing.includes(key) ? "border-destructive" : undefined} {...props} />
      {missing.includes(key) && <p id={`cp-${key}-error`} className="text-xs text-destructive">Enter the {label.toLowerCase()}</p>}
    </div>
  );
  const choice = (key: keyof FormState, label: string, options: { value: string; label: string }[]) => (
    <div className="space-y-1.5">
      <Label htmlFor={`cp-${key}`}>{label}</Label>
      <Select value={form[key]} onValueChange={set(key)}>
        <SelectTrigger id={`cp-${key}`} aria-invalid={missing.includes(key)} className={missing.includes(key) ? "border-destructive" : undefined}>
          <SelectValue placeholder="Choose…" />
        </SelectTrigger>
        <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
      {missing.includes(key) && <p className="text-xs text-destructive">Choose the {label.toLowerCase()}</p>}
    </div>
  );

  return (
    <form onSubmit={submit} noValidate className="space-y-5">
      {!booksOnly && (
        <div className="grid gap-4 sm:grid-cols-6">
          {field("business_name", "Business name", { maxLength: 200, autoComplete: "organization" }, "sm:col-span-6")}
          {field("business_address", "Street address", { autoComplete: "street-address" }, "sm:col-span-6")}
          {field("business_city", "City", { autoComplete: "address-level2" }, "sm:col-span-3")}
          {field("business_state", "State", { maxLength: 2, autoComplete: "address-level1" }, "sm:col-span-1")}
          {field("business_zip", "ZIP code", { autoComplete: "postal-code" }, "sm:col-span-2")}
          {field("business_phone", "Phone number", { type: "tel", autoComplete: "tel" }, "sm:col-span-3")}
          {field("ein", "EIN (optional)", { placeholder: "XX-XXXXXXX" }, "sm:col-span-3")}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {choice("business_type", "Business type", BUSINESS_TYPES.map((t) => ({ value: t, label: t })))}
        {choice("fiscal_month", "Fiscal year starts in", MONTHS.map((m, i) => ({ value: String(i + 1), label: m })))}
        {choice("accounting_method", "Accounting method", [{ value: "accrual", label: "Accrual" }, { value: "cash", label: "Cash" }])}
        <div className="space-y-1.5">
          <Label htmlFor="cp-currency">Default currency</Label>
          <Input id="cp-currency" value="US dollar (USD)" disabled />
        </div>
      </div>
      <Button type="submit" disabled={saving}>
        {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{booksOnly ? "Save" : "Save company profile"}
      </Button>
    </form>
  );
}
