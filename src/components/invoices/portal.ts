import { supabase } from "@/integrations/supabase/client";

/**
 * Links an invoice to the client's portal account (an accepted invitation
 * for that email), so the client sees it under My invoices. The portal only
 * ever shows invoices that are not drafts.
 */
export async function linkInvoiceToPortal(firmId: string, invoiceId: string, clientEmail: string | null | undefined): Promise<void> {
  const email = clientEmail?.trim();
  if (!email) return;
  const { data: invitation } = await supabase.from("client_invitations").select("client_user_id")
    .eq("user_id", firmId).eq("client_email", email).eq("status", "accepted")
    .not("client_user_id", "is", null).limit(1).maybeSingle();
  if (invitation?.client_user_id) {
    await supabase.from("invoices").update({ client_user_id: invitation.client_user_id }).eq("id", invoiceId);
  }
}
