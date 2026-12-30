// POST /functions/v1/bank-sync-due   (scheduler only: x-cron-secret)
//
// Nightly catch-up for messages from Plaid that never arrived.
import { errorResponse, HttpError, isInternalRequest, jsonResponse, serviceClient } from "../_shared/security.ts";
import { plaidSetup } from "../_shared/plaid/client.ts";
import { rpc, syncConnection } from "../_shared/plaid/sync.ts";

Deno.serve(async (req) => {
  try {
    if (!isInternalRequest(req)) throw new HttpError(401, "Not allowed");
    const admin = serviceClient(), plaid = plaidSetup();
    const ids = await rpc<string[]>(admin, "_bank_due", { p_limit: 40 });
    let failed = 0;
    // A few at a time; one bank failing doesn't stop the others.
    for (let i = 0; i < ids.length; i += 4) {
      const done = await Promise.allSettled(ids.slice(i, i + 4).map((id) => syncConnection(admin, plaid, id)));
      failed += done.filter((d) => d.status === "rejected").length;
    }
    return jsonResponse({ ok: true, synced: ids.length - failed, failed });
  } catch (error) {
    return errorResponse(error);
  }
});
