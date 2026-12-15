// POST /functions/v1/partner-client-enroll. Logic and documentation: ./handler.ts
import { handle } from "./handler.ts";

Deno.serve((req) => handle(req));
