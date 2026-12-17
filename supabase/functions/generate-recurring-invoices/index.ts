import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.78.0';

import { corsHeaders, isInternalRequest, jsonResponse } from "../_shared/security.ts";

// Generates the recurring invoices that are due, for every firm.
//
// The work is done by the database function generate_due_recurring_invoices():
// each billing period is claimed in recurring_invoice_runs (unique per
// schedule and period) in the same transaction that creates and posts the
// invoice, so a period can never be invoiced twice, however often or
// concurrently this runs. This function only adds the client-portal link and
// emails the invoices whose schedule is set to send automatically.

interface GeneratedRow {
  recurring_invoice_id: string;
  period_start: string;
  invoice_id: string;
  invoice_number: string;
  auto_send: boolean;
  client_email: string | null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  // Scheduled job: only the scheduler (CRON_SECRET header) or another
  // server function (service-role key) may run it.
  if (!isInternalRequest(req)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    const { data, error } = await supabase.rpc('generate_due_recurring_invoices', {});
    if (error) throw error;
    const generated = (data ?? []) as GeneratedRow[];
    console.log(`Generated ${generated.length} recurring invoices`);

    const results = [];
    for (const row of generated) {
      const result: Record<string, unknown> = {
        recurring_id: row.recurring_invoice_id,
        period: row.period_start,
        invoice_id: row.invoice_id,
        invoice_number: row.invoice_number,
        success: true,
      };

      // Link the invoice to the client's portal account, if they have one.
      if (row.client_email) {
        const { data: inv } = await supabase.from('invoices').select('user_id').eq('id', row.invoice_id).maybeSingle();
        if (inv) {
          const { data: invitation } = await supabase
            .from('client_invitations')
            .select('client_user_id')
            .eq('user_id', inv.user_id)
            .eq('client_email', row.client_email)
            .eq('status', 'accepted')
            .not('client_user_id', 'is', null)
            .maybeSingle();
          if (invitation?.client_user_id) {
            await supabase.from('invoices').update({ client_user_id: invitation.client_user_id }).eq('id', row.invoice_id);
          }
        }
      }

      if (row.auto_send && row.client_email) {
        const { error: sendError } = await supabase.functions.invoke('send-invoice', { body: { invoiceId: row.invoice_id } });
        result.emailed = !sendError;
        if (sendError) console.error(`Error emailing invoice ${row.invoice_number}:`, sendError);
      }
      results.push(result);
    }

    return new Response(
      JSON.stringify({ message: `Generated ${generated.length} recurring invoices`, generated: generated.length, results }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Error in generate-recurring-invoices function:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
