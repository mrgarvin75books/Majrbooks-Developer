// File validation and storage paths for documents sent from MAJR Pro.
//
// Paths follow the layout ClientDetails.tsx already lists, inside a fixed
// "From MAJR Pro" subfolder (decision 2026-12-10):
//
//   client-documents/{firm_owner_id}/{client_id}/From MAJR Pro/{Date.now()}_{safe_name}
//
// The storage RLS helper can_access_client_document() accepts this path for the
// firm's owner and team (owner + client checked on parts[1] and parts[2]).
// Every path segment is built here from server-side values; nothing in a
// request can choose the folder.

import { assertUuid } from "./security.ts";
import { PartnerError } from "./partnerAuth.ts";

export const PARTNER_BUCKET = "client-documents";
export const PARTNER_FOLDER = "From MAJR Pro";
/** Same as the bucket's file_size_limit (50 MB). */
export const MAX_FILE_BYTES = 52_428_800;
const MAX_NAME_LENGTH = 200;

/** Allowed content types and the file extensions each may carry. */
export const ALLOWED_TYPES: Record<string, string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/heic": ["heic"],
  "image/heif": ["heif"],
  "image/tiff": ["tif", "tiff"],
  "text/csv": ["csv"],
  "text/plain": ["txt"],
  "application/vnd.ms-excel": ["xls", "csv"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/msword": ["doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
};

/** Exactly the transformation ClientDetails.tsx applies on upload. */
export function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export interface ValidatedFile {
  originalName: string;
  safeName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
}

function invalid(message: string): never {
  throw new PartnerError("invalid_request", message, message);
}

export function validateFileMeta(input: {
  file_name?: unknown;
  content_type?: unknown;
  size_bytes?: unknown;
  sha256?: unknown;
}): ValidatedFile {
  const name = input.file_name;
  if (typeof name !== "string" || name.trim() === "") invalid("file_name is required");
  if (name.length > MAX_NAME_LENGTH) invalid(`file_name must be at most ${MAX_NAME_LENGTH} characters`);
  if (/[\/\\]/.test(name)) invalid("file_name must not contain a path");
  // deno-lint-ignore no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(name)) invalid("file_name must not contain control characters");

  const safeName = sanitizeFileName(name.trim());
  // Leading dots would hide the file (and ".keep" is the folder marker).
  if (safeName.startsWith(".")) invalid("file_name must not start with a dot");

  const dot = safeName.lastIndexOf(".");
  const ext = dot > 0 ? safeName.slice(dot + 1).toLowerCase() : "";
  if (!ext) invalid("file_name must have an extension");

  const contentType = typeof input.content_type === "string" ? input.content_type.trim().toLowerCase() : "";
  const allowedExts = ALLOWED_TYPES[contentType];
  if (!allowedExts) invalid("content_type is not an accepted document type");
  if (!allowedExts.includes(ext)) invalid(`a .${ext} file can't have content_type ${contentType}`);

  const size = input.size_bytes;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1) invalid("size_bytes must be a positive integer");
  if (size > MAX_FILE_BYTES) invalid("file is larger than 50 MB");

  let sha256: string | null = null;
  if (input.sha256 !== undefined && input.sha256 !== null && input.sha256 !== "") {
    if (typeof input.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(input.sha256)) {
      invalid("sha256 must be 64 hex characters");
    }
    sha256 = input.sha256.toLowerCase();
  }

  return { originalName: name.trim(), safeName, contentType, sizeBytes: size, sha256 };
}

export function buildPartnerStoragePath(
  ownerId: string,
  clientId: string,
  safeName: string,
  nowMs: number = Date.now(),
): string {
  assertUuid(ownerId, "owner");
  assertUuid(clientId, "client_id");
  if (!safeName || safeName !== sanitizeFileName(safeName) || safeName.startsWith(".")) {
    throw new Error("buildPartnerStoragePath needs a sanitized file name");
  }
  return [ownerId, clientId, PARTNER_FOLDER, `${nowMs}_${safeName}`].join("/");
}

export interface StoredObject {
  size: number | null;
  mimetype: string | null;
}

/**
 * Looks up one object in the client-documents bucket by its full path.
 * Returns null when it isn't there (yet).
 */
export async function findStoredObject(
  // deno-lint-ignore no-explicit-any
  admin: { storage: { from: (bucket: string) => any } },
  path: string,
): Promise<StoredObject | null> {
  const slash = path.lastIndexOf("/");
  const folder = path.slice(0, slash);
  const name = path.slice(slash + 1);
  const { data, error } = await admin.storage.from(PARTNER_BUCKET).list(folder, { search: name, limit: 100 });
  if (error) throw new Error(`storage list failed: ${error.message}`);
  const entry = (data ?? []).find((o: { name: string; id: string | null }) => o.name === name && o.id !== null);
  if (!entry) return null;
  const meta = (entry.metadata ?? {}) as { size?: number; mimetype?: string };
  return { size: typeof meta.size === "number" ? meta.size : null, mimetype: meta.mimetype ?? null };
}
