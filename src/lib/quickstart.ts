/**
 * Quickstart Center: types and the logic the pages, the player and the admin
 * screens share. What completes a step is decided by the database
 * (20261224100000_quickstart_center.sql), never here.
 */

export type CompletionRule =
  | "video_watched" | "company_profile" | "client_created" | "data_imported"
  | "transactions_learned" | "report_viewed" | "checklist";

export interface StepInstruction { title: string; detail: string; link?: string; link_label?: string }
export interface ChecklistItem { id: string; label: string }

export interface OnboardingStep {
  id: string;
  step_key: string;
  title: string;
  summary: string;
  body: string;
  instructions: StepInstruction[];
  checklist: ChecklistItem[];
  action_label: string | null;
  action_path: string | null;
  completion_rule: CompletionRule;
  completion_hint: string;
  display_order: number;
  is_published: boolean;
  is_builtin: boolean;
}

export interface StepProgress {
  step_id: string;
  checked_items: string[];
  video_percent: number;
  completed_at: string | null;
  completed_via: string | null;
}

export interface QuickstartSettings {
  welcome_heading: string;
  welcome_intro: string;
  video_url: string | null;
  video_title: string;
  video_description: string;
  video_thumbnail_url: string | null;
}

export interface Tutorial {
  id: string;
  title: string;
  description: string;
  category: string;
  video_url: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  display_order: number;
  is_published: boolean;
}

export const TUTORIAL_CATEGORIES = [
  { id: "getting-started", label: "Getting Started" },
  { id: "company-setup", label: "Company Setup" },
  { id: "client-management", label: "Client Management" },
  { id: "statements-imports", label: "Bank Statements and Imports" },
  { id: "transaction-management", label: "Transaction Management" },
  { id: "bank-reconciliation", label: "Bank Reconciliation" },
  { id: "invoicing-billing", label: "Invoicing and Billing" },
  { id: "financial-reports", label: "Financial Reports" },
] as const;

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** jsonb arrays come back as unknown JSON; anything malformed is dropped. */
export function parseInstructions(json: unknown): StepInstruction[] {
  if (!Array.isArray(json)) return [];
  return json.filter((i) => i && typeof i === "object" && text(i.title)).map((i) => ({
    title: text(i.title),
    detail: text(i.detail),
    ...(isSafeUrl(text(i.link)) ? { link: text(i.link), link_label: text(i.link_label) || "Open" } : {}),
  }));
}

export function parseChecklist(json: unknown): ChecklistItem[] {
  if (!Array.isArray(json)) return [];
  return json.filter((i) => i && typeof i === "object" && text(i.id) && text(i.label)).map((i) => ({ id: text(i.id), label: text(i.label) }));
}

/** Same rule as is_safe_media_url() in the database: https, or a path on this site. */
export function isSafeUrl(url: string): boolean {
  return url.length <= 2000 && /^(https:\/\/\S+|\/([^/\\\s][^\\\s]*)?)$/.test(url);
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------
export interface ProgressSummary {
  completed: number;
  total: number;
  percent: number;
  finished: boolean;
  /** The first step that is not completed. */
  current: OnboardingStep | null;
}

export function summarizeProgress(steps: OnboardingStep[], progress: StepProgress[]): ProgressSummary {
  const done = new Set(progress.filter((p) => p.completed_at).map((p) => p.step_id));
  const completed = steps.filter((s) => done.has(s.id)).length;
  const total = steps.length;
  return {
    completed,
    total,
    percent: total ? Math.round((completed / total) * 100) : 0,
    finished: total > 0 && completed === total,
    current: steps.find((s) => !done.has(s.id)) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Video addresses
// ---------------------------------------------------------------------------
export type VideoSource =
  | { kind: "file"; url: string }
  | { kind: "youtube"; id: string; embedUrl: string; thumbnail: string }
  | { kind: "vimeo"; id: string; embedUrl: string };

/** Works out how to play an address: YouTube, Vimeo, or a video file. Null when it can't be played. */
export function parseVideoUrl(raw: string | null | undefined): VideoSource | null {
  const url = (raw ?? "").trim();
  if (!url || !isSafeUrl(url)) return null;
  if (url.startsWith("/")) return { kind: "file", url };
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^(www|m)\./, "");

  if (host === "youtu.be" || host === "youtube.com" || host === "youtube-nocookie.com") {
    const id = host === "youtu.be"
      ? u.pathname.slice(1).split("/")[0]
      : u.searchParams.get("v") ?? /^\/(?:embed|shorts|live)\/([^/]+)/.exec(u.pathname)?.[1] ?? "";
    if (!/^[\w-]{11}$/.test(id)) return null;
    return {
      kind: "youtube", id,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}?enablejsapi=1&rel=0&autoplay=1`,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const m = /^\/(?:video\/)?(\d+)(?:\/([0-9a-f]+))?/.exec(u.pathname);
    if (!m) return null;
    const hash = u.searchParams.get("h") ?? m[2];   // unlisted videos need their hash
    const q = new URLSearchParams({ autoplay: "1", ...(hash ? { h: hash } : {}) });
    return { kind: "vimeo", id: m[1], embedUrl: `https://player.vimeo.com/video/${m[1]}?${q}` };
  }
  return { kind: "file", url };
}

/**
 * Counts the seconds that were really played. A jump (seeking) covers
 * nothing, and replaying a part does not count twice.
 */
export class WatchTracker {
  private seen = new Set<number>();
  private last: number | null = null;

  update(position: number) {
    if (this.last !== null) {
      const step = position - this.last;
      // Players report every 0.25 to 1 s; allow for 2x speed.
      if (step > 0 && step <= 2.5) for (let s = Math.floor(this.last); s <= Math.floor(position); s++) this.seen.add(s);
    }
    this.last = position;
  }

  /** The position jumped: don't count the gap. */
  seek() { this.last = null; }

  percent(duration: number): number {
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    const total = Math.max(1, Math.floor(duration));
    let n = 0;
    for (const s of this.seen) if (s < total) n++;
    return Math.min(100, Math.floor((n / total) * 100));
  }
}

// ---------------------------------------------------------------------------
// Durations: 90 <-> "1:30"
// ---------------------------------------------------------------------------
export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds < 0) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

/** "1:30" or "1:02:30" to seconds; null when empty, undefined when it isn't a duration. */
export function parseDuration(input: string): number | null | undefined {
  const v = input.trim();
  if (!v) return null;
  if (!/^\d{1,3}(:[0-5]\d){1,2}$/.test(v)) return undefined;
  const total = v.split(":").reduce((acc, p) => acc * 60 + Number(p), 0);
  return total > 0 && total <= 86400 ? total : undefined;
}

export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
}
