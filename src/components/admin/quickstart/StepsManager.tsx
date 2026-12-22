import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { QuickstartError } from "@/components/quickstart/QuickstartShell";
import { useToast } from "@/hooks/use-toast";
import { toStep } from "@/hooks/useQuickstart";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { isSafeUrl, slugify, type CompletionRule, type OnboardingStep } from "@/lib/quickstart";
import { ConfirmDelete, MoveButtons, moved, useQuickstartChanged, useReorder, useSaveError } from "./shared";

const RULES: Record<CompletionRule, string> = {
  video_watched: "The introduction video has been watched",
  company_profile: "The company profile is filled in",
  client_created: "The firm has a client",
  data_imported: "A statement was imported or a transaction recorded",
  transactions_learned: "The checklist is ticked or a transaction was categorized",
  report_viewed: "A financial statement with data was opened",
  checklist: "Every checklist item is ticked",
};

type Draft = Omit<OnboardingStep, "id" | "display_order"> & { id: string | null };
const newId = () => crypto.randomUUID().slice(0, 8);
const blank = (): Draft => ({
  id: null, step_key: "", title: "", summary: "", body: "", instructions: [], checklist: [{ id: newId(), label: "" }],
  action_label: "", action_path: "", completion_rule: "checklist", completion_hint: "", is_published: false, is_builtin: false,
});

/** The guide's steps: text, instructions, checklist, order and visibility. */
export function StepsManager() {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["quickstart", "steps", "admin"],
    queryFn: async () => {
      const { data: rows, error: failed } = await supabase.from("onboarding_steps").select("*").order("display_order").order("created_at");
      if (failed) throw failed;
      return (rows ?? []).map(toStep);
    },
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<OnboardingStep | null>(null);
  const reorder = useReorder("steps");
  const changed = useQuickstartChanged();
  const onError = useSaveError();
  const publish = useMutation({
    mutationFn: async (s: OnboardingStep) => {
      const { error: failed } = await supabase.from("onboarding_steps").update({ is_published: !s.is_published }).eq("id", s.id);
      if (failed) throw failed;
    },
    onSuccess: changed, onError: onError("The step wasn't changed"),
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error: failed } = await supabase.from("onboarding_steps").delete().eq("id", id);
      if (failed) throw failed;
    },
    onSuccess: () => { setDeleting(null); return changed(); }, onError: onError("The step wasn't deleted"),
  });

  if (error) return <QuickstartError error={error} onRetry={() => void refetch()} />;
  if (isPending) return <Skeleton className="h-96 w-full" />;
  const steps = data ?? [], ids = steps.map((s) => s.id);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          Published steps count toward everyone's progress. Built-in steps can be edited or unpublished, but not deleted.
        </p>
        <Button size="sm" onClick={() => setDraft(blank())}><Plus className="mr-2 h-4 w-4" />Add step</Button>
      </div>
      <ol className="divide-y rounded-lg border">
        {steps.map((s, i) => (
          <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 sm:px-4">
            <span className="w-5 text-sm tabular-nums text-muted-foreground">{i + 1}</span>
            <div className="min-w-0 flex-1 basis-48">
              <p className="font-medium">{s.title}{s.is_builtin && <Badge variant="outline" className="ml-2">Built-in</Badge>}</p>
              <p className="text-sm text-muted-foreground">Done when: {RULES[s.completion_rule].toLowerCase()}</p>
            </div>
            <div className="flex items-center gap-1">
              <label className="mr-2 flex items-center gap-2 text-sm text-muted-foreground">
                <Switch checked={s.is_published} disabled={publish.isPending} onCheckedChange={() => publish.mutate(s)} aria-label={`Publish ${s.title}`} />
                {s.is_published ? "Published" : "Draft"}
              </label>
              <MoveButtons name={s.title} first={i === 0} last={i === steps.length - 1} disabled={reorder.isPending} onMove={(by) => reorder.mutate(moved(ids, i, by))} />
              <Button size="icon" variant="ghost" aria-label={`Edit ${s.title}`} onClick={() => setDraft({ ...s, action_label: s.action_label ?? "", action_path: s.action_path ?? "" })}><Pencil className="h-4 w-4" /></Button>
              {!s.is_builtin && <Button size="icon" variant="ghost" aria-label={`Delete ${s.title}`} onClick={() => setDeleting(s)}><Trash2 className="h-4 w-4" /></Button>}
            </div>
          </li>
        ))}
      </ol>

      {draft && <StepDialog key={draft.id ?? "new"} initial={draft} steps={steps} onClose={() => setDraft(null)} />}
      <ConfirmDelete open={!!deleting} title={`Delete "${deleting?.title}"?`} busy={remove.isPending}
        onCancel={() => setDeleting(null)} onConfirm={() => deleting && remove.mutate(deleting.id)}>
        The step and everyone's progress on it are deleted. This can't be undone. To hide it for now, unpublish it instead.
      </ConfirmDelete>
    </div>
  );
}

function StepDialog({ initial, steps, onClose }: { initial: Draft; steps: OnboardingStep[]; onClose: () => void }) {
  const [d, setD] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const { toast } = useToast();
  const changed = useQuickstartChanged();
  const set = (patch: Partial<Draft>) => { setD({ ...d, ...patch }); setProblem(null); };
  const setAt = <T,>(list: T[], i: number, patch: Partial<T>) => list.map((x, j) => (j === i ? { ...x, ...patch } : x));

  const save = useMutation({
    mutationFn: async (values: ReturnType<typeof clean>) => {
      const row = { ...values, instructions: values.instructions as unknown as Json, checklist: values.checklist as unknown as Json };
      if (d.id) {
        const { error } = await supabase.from("onboarding_steps").update(row).eq("id", d.id);
        if (error) throw error;
        return;
      }
      const taken = new Set(steps.map((s) => s.step_key));
      const base = slugify(d.title) || "step";
      const { error } = await supabase.from("onboarding_steps").insert({
        ...row, completion_rule: "checklist",
        step_key: taken.has(base) ? `${base}-${newId()}` : base,
        display_order: Math.max(0, ...steps.map((s) => s.display_order)) + 1,
      });
      if (error) throw error;
    },
    onSuccess: () => { toast({ title: "Step saved" }); void changed(); onClose(); },
    onError: useSaveError()("The step wasn't saved"),
  });

  const clean = () => ({
    title: d.title.trim(), summary: d.summary.trim(), body: d.body.trim(),
    completion_hint: d.completion_hint.trim(), is_published: d.is_published,
    action_label: d.action_label?.trim() || null, action_path: d.action_path?.trim() || null,
    instructions: d.instructions.filter((i) => i.title.trim() || i.detail.trim() || i.link?.trim()).map((i) => ({
      title: i.title.trim(), detail: i.detail.trim(),
      ...(i.link?.trim() ? { link: i.link.trim(), link_label: i.link_label?.trim() || "Open" } : {}),
    })),
    checklist: d.checklist.map((c) => ({ id: c.id, label: c.label.trim() })).filter((c) => c.label),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = clean();
    const links = [v.action_path, ...v.instructions.map((i) => i.link)].filter((l): l is string => !!l);
    const bad = links.find((l) => !isSafeUrl(l));
    const found = !v.title ? "Enter a title."
      : v.instructions.some((i) => !i.title) ? "Give each instruction a title."
      : bad ? `"${bad}" isn't a valid link. Use a page in the app, like /bank-transactions, or an https address.`
      : !!v.action_label !== !!v.action_path ? "A button needs both a label and a link."
      : d.completion_rule === "checklist" && !v.checklist.length ? "Add at least one checklist item: ticking them completes this step."
      : null;
    setProblem(found);
    if (!found) save.mutate(v);
  };

  return (
    <Dialog open onOpenChange={(v) => { if (!v && !save.isPending) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{d.id ? "Edit step" : "Add step"}</DialogTitle>
          <DialogDescription>Done when: {RULES[d.completion_rule].toLowerCase()}.{d.is_builtin && " Built-in steps keep this requirement."}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-5">
          <div className="space-y-1.5"><Label htmlFor="st-title">Title</Label><Input id="st-title" value={d.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} /></div>
          <div className="space-y-1.5"><Label htmlFor="st-summary">Summary</Label><Input id="st-summary" value={d.summary} maxLength={300} onChange={(e) => set({ summary: e.target.value })} /></div>
          <div className="space-y-1.5"><Label htmlFor="st-body">Text</Label><Textarea id="st-body" rows={5} value={d.body} maxLength={4000} onChange={(e) => set({ body: e.target.value })} /></div>
          <div className="space-y-1.5"><Label htmlFor="st-hint">What the reader must do to complete it</Label><Input id="st-hint" value={d.completion_hint} maxLength={400} onChange={(e) => set({ completion_hint: e.target.value })} /></div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor="st-al">Button label</Label><Input id="st-al" value={d.action_label ?? ""} maxLength={60} onChange={(e) => set({ action_label: e.target.value })} /></div>
            <div className="space-y-1.5"><Label htmlFor="st-ap">Button link</Label><Input id="st-ap" value={d.action_path ?? ""} placeholder="/bank-transactions" onChange={(e) => set({ action_path: e.target.value })} /></div>
          </div>

          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Instructions</legend>
            {d.instructions.map((ins, i) => (
              <div key={i} className="space-y-2 rounded-lg border p-3">
                <div className="flex gap-2">
                  <Input aria-label={`Instruction ${i + 1} title`} placeholder="Title" value={ins.title} onChange={(e) => set({ instructions: setAt(d.instructions, i, { title: e.target.value }) })} />
                  <Button type="button" size="icon" variant="ghost" aria-label={`Remove instruction ${i + 1}`} onClick={() => set({ instructions: d.instructions.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
                </div>
                <Textarea rows={2} aria-label={`Instruction ${i + 1} text`} placeholder="Text" value={ins.detail} onChange={(e) => set({ instructions: setAt(d.instructions, i, { detail: e.target.value }) })} />
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input aria-label={`Instruction ${i + 1} link`} placeholder="Link (optional)" value={ins.link ?? ""} onChange={(e) => set({ instructions: setAt(d.instructions, i, { link: e.target.value }) })} />
                  <Input aria-label={`Instruction ${i + 1} link label`} placeholder="Link label" value={ins.link_label ?? ""} onChange={(e) => set({ instructions: setAt(d.instructions, i, { link_label: e.target.value }) })} />
                </div>
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => set({ instructions: [...d.instructions, { title: "", detail: "" }] })}><Plus className="mr-2 h-4 w-4" />Add instruction</Button>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">Checklist</legend>
            {d.checklist.map((c, i) => (
              <div key={c.id} className="flex gap-2">
                <Input aria-label={`Checklist item ${i + 1}`} value={c.label} maxLength={300} onChange={(e) => set({ checklist: setAt(d.checklist, i, { label: e.target.value }) })} />
                <Button type="button" size="icon" variant="ghost" aria-label={`Remove checklist item ${i + 1}`} onClick={() => set({ checklist: d.checklist.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => set({ checklist: [...d.checklist, { id: newId(), label: "" }] })}><Plus className="mr-2 h-4 w-4" />Add checklist item</Button>
          </fieldset>

          <label className="flex items-center gap-3 text-sm"><Switch checked={d.is_published} onCheckedChange={(v) => set({ is_published: v })} />Published</label>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={save.isPending}>{save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save step</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
