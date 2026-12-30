// POST /functions/v1/financial-insights. Logic and documentation: ./handler.ts
import { handle } from "./handler.ts";

Deno.serve((req) => handle(req));
