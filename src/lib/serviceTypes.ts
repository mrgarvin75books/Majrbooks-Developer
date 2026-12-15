/** Service classification sent by MAJR Pro (clients.service_type). */
export const SERVICE_TYPE_LABELS: Record<string, string> = {
  tax_preparation: "Tax Preparation",
  bookkeeping: "Bookkeeping",
  tax_and_bookkeeping: "Tax Preparation + Bookkeeping",
  tax_advisory: "Tax Advisory",
  other: "Other Services",
};

export function serviceTypeLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  return SERVICE_TYPE_LABELS[value] ?? value;
}

/** EIN / SSN shown with only the last 4 digits. */
export function maskTaxId(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 ? `•••••${digits.slice(-4)}` : "••••";
}
