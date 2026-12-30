/** A headline figure; null shows as a dash with the note saying why. */
export function Tile({ label, value, note }: { label: string; value: string | null; note?: string }) {
  return (
    <div className="bg-card p-4 sm:p-5">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value ?? "—"}</p>
      {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}
