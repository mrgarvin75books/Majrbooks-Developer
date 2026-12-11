// POST /functions/v1/partner-upload-link. Logic and documentation: ./handler.ts
import { handle } from "./handler.ts";

Deno.serve((req) => handle(req));
