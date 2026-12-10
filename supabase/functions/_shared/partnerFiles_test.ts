// Run: DENO_NO_PACKAGE_JSON=1 deno test --allow-env supabase/functions/_shared/partner*_test.ts
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { PartnerError } from "./partnerAuth.ts";
import {
  buildPartnerStoragePath,
  MAX_FILE_BYTES,
  PARTNER_FOLDER,
  sanitizeFileName,
  validateFileMeta,
} from "./partnerFiles.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const CLIENT = "22222222-2222-4222-8222-222222222222";
const ok = { file_name: "W-2 2026 (final).pdf", content_type: "application/pdf", size_bytes: 1234 };

Deno.test("sanitizeFileName matches ClientDetails.tsx", () => {
  // ClientDetails.tsx: file.name.replace(/[^a-zA-Z0-9._-]/g, "_")
  const appRule = (n: string) => n.replace(/[^a-zA-Z0-9._-]/g, "_");
  for (const n of ["W-2 2026 (final).pdf", "Résumé.docx", "a b&c.xlsx", "über_ü.png", "x.y.z.csv"]) {
    assertEquals(sanitizeFileName(n), appRule(n));
  }
});

Deno.test("valid file metadata", () => {
  const v = validateFileMeta({ ...ok, sha256: "A".repeat(64) });
  assertEquals(v.safeName, "W-2_2026__final_.pdf");
  assertEquals(v.originalName, "W-2 2026 (final).pdf");
  assertEquals(v.contentType, "application/pdf");
  assertEquals(v.sha256, "a".repeat(64));
  assertEquals(validateFileMeta({ ...ok, content_type: "Application/PDF" }).contentType, "application/pdf");
  assertEquals(validateFileMeta({ ...ok, size_bytes: MAX_FILE_BYTES }).sizeBytes, MAX_FILE_BYTES);
});

Deno.test("rejects unsafe or invalid file metadata", () => {
  const bad: Record<string, unknown>[] = [
    { ...ok, file_name: "" },
    { ...ok, file_name: "   " },
    { ...ok, file_name: "../../etc/passwd.pdf" },
    { ...ok, file_name: "folder/x.pdf" },
    { ...ok, file_name: "folder\\x.pdf" },
    { ...ok, file_name: "evil\u0000.pdf" },
    { ...ok, file_name: ".keep" },
    { ...ok, file_name: ".hidden.pdf" },
    { ...ok, file_name: "noextension" },
    { ...ok, file_name: "x".repeat(197) + ".pdf" },
    { ...ok, file_name: "script.exe", content_type: "application/x-msdownload" },
    { ...ok, file_name: "page.html", content_type: "text/html" },
    { ...ok, file_name: "image.svg", content_type: "image/svg+xml" },
    { ...ok, file_name: "renamed.exe", content_type: "application/pdf" },
    { ...ok, file_name: "photo.png", content_type: "application/pdf" },
    { ...ok, content_type: undefined },
    { ...ok, size_bytes: 0 },
    { ...ok, size_bytes: -5 },
    { ...ok, size_bytes: 1.5 },
    { ...ok, size_bytes: "100" },
    { ...ok, size_bytes: MAX_FILE_BYTES + 1 },
    { ...ok, sha256: "not-a-hash" },
  ];
  for (const input of bad) {
    assertThrows(() => validateFileMeta(input), PartnerError, undefined, JSON.stringify(input).slice(0, 80));
  }
});

Deno.test("storage path follows the app layout inside the MAJR Pro folder", () => {
  const path = buildPartnerStoragePath(OWNER, CLIENT, "W-2_2026.pdf", 1765000000000);
  assertEquals(path, `${OWNER}/${CLIENT}/${PARTNER_FOLDER}/1765000000000_W-2_2026.pdf`);
  // storage.foldername(path)[1] = owner, [2] = client: what can_access_client_document() checks
  const parts = path.split("/");
  assertEquals(parts[0], OWNER);
  assertEquals(parts[1], CLIENT);
  assertEquals(parts.length, 4);
});

Deno.test("storage path refuses unsanitized names and non-uuid ids", () => {
  assertThrows(() => buildPartnerStoragePath(OWNER, CLIENT, "../x.pdf"));
  assertThrows(() => buildPartnerStoragePath(OWNER, CLIENT, "a b.pdf"));
  assertThrows(() => buildPartnerStoragePath(OWNER, CLIENT, ".keep"));
  assertThrows(() => buildPartnerStoragePath("not-a-uuid", CLIENT, "x.pdf"));
  assertThrows(() => buildPartnerStoragePath(OWNER, `${CLIENT}/..`, "x.pdf"));
});
