// Shared by partner-client-match and partner-client-enroll: finding a firm's
// existing MAJR Books clients that may be the same as a MAJR Pro client.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export const MAX_CANDIDATES = 5;

export interface CandidateRow {
  id: string;
  client_name: string;
  business_name: string | null;
  email: string | null;
}

/** Escapes a value for an exact ILIKE match (no wildcards). */
function likeExact(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Up to 5 clients of this firm WITHOUT an external_ref whose email, client
 * name or business name equals one of the given values (case-insensitive,
 * exact). Clients already linked to another MAJR Pro client are never offered.
 */
export async function findCandidates(
  admin: SupabaseClient,
  ownerId: string,
  criteria: { email: string | null; clientName: string | null; businessName: string | null },
): Promise<CandidateRow[]> {
  const found = new Map<string, CandidateRow>();
  const tries: [keyof CandidateRow, string | null][] = [
    ["email", criteria.email],
    ["client_name", criteria.clientName],
    ["business_name", criteria.businessName],
    ["client_name", criteria.businessName],
    ["business_name", criteria.clientName],
  ];
  for (const [column, value] of tries) {
    if (!value || found.size >= MAX_CANDIDATES) continue;
    const { data, error } = await admin
      .from("clients")
      .select("id, client_name, business_name, email")
      .eq("user_id", ownerId)
      .is("external_ref", null)
      .ilike(column, likeExact(value))
      .limit(20);
    if (error) throw new Error(`candidate lookup failed: ${error.message}`);
    // Re-check exactly in code: PostgREST also treats "*" as a wildcard.
    for (const row of (data ?? []) as CandidateRow[]) {
      const cell = (row[column] ?? "").trim().toLowerCase();
      if (cell === value.trim().toLowerCase() && found.size < MAX_CANDIDATES) found.set(row.id, row);
    }
  }
  return [...found.values()];
}

/** Public shape of a candidate in API answers. */
export function candidateJson(c: CandidateRow) {
  return { client_id: c.id, client_name: c.client_name, business_name: c.business_name, email: c.email };
}

/** Where MAJR Books is served; used to build "View in MAJR Books" links. */
export function appUrl(): string {
  const raw = Deno.env.get("APP_URL") || "https://majrbooks.com";
  try {
    return new URL(raw).origin;
  } catch {
    return "https://majrbooks.com";
  }
}

/** In-app path of a client's profile page. */
export function clientProfilePath(clientId: string): string {
  return `/client/${clientId}`;
}

/**
 * "View in MAJR Books" link. Opens /sso, which signs the staff member in
 * (MAJR Pro appends `&t=<SSO token>` for Option A, or answers the frame's
 * postMessage for Option B) and then opens the client's profile.
 */
export function clientProfileUrl(clientId: string): string {
  return `${appUrl()}/sso#to=${encodeURIComponent(clientProfilePath(clientId))}`;
}
