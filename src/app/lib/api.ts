import { getToken } from "./auth-client";

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL || "https://sabter-ai-mufti-backend.hf.space";

export interface Chat {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface Source {
  title: string;
  reference?: string;
  content: string;
  /** Book tag, volume and page — deep-link a citation to the exact original page. */
  slug?: string;
  jild?: number | null;
  page?: number | null;
  score?: number;
}

export interface ChatMessageDTO {
  role: "user" | "assistant";
  content: string;
  sources?: Source[] | null;
}

// Markers of a reply that carries no ruling — the "no mustanad reference" refusal
// or the "I only cover Islamic matters" out-of-scope reply. Mirrors the backend's
// _REFUSAL_MARKERS. Citations must never render under such an answer.
const REFUSAL_MARKERS = [
  "مستند حوالہ نہیں",
  "mustanad hawala nahi",
  "authentic reference on this matter",
  "صرف اسلامی مسائل",
  "sirf islami masail",
  "only have knowledge about islamic matters",
  "only cover islamic matters",
];

/** True when the answer text is a refusal / out-of-scope reply (no ruling given). */
export function isRefusalAnswer(text: string | null | undefined): boolean {
  const low = (text || "").toLowerCase();
  return REFUSAL_MARKERS.some((m) => low.includes(m.toLowerCase()));
}

/**
 * The chat stream ends with this record separator followed by base64(JSON) of the
 * sources the answer actually cited — which replaces the provisional X-Sources
 * header (every passage retrieved, cited or not).
 */
export const SOURCES_TRAILER = "\x1e";

/** Split a (possibly still streaming) reply into its text and its cited sources. */
export function splitSourcesTrailer(raw: string): { text: string; cited: Source[] | null } {
  const at = raw.indexOf(SOURCES_TRAILER);
  if (at === -1) return { text: raw, cited: null };
  return { text: raw.slice(0, at), cited: decodeSources(raw.slice(at + 1)) };
}

/** Decode the base64(JSON) X-Sources header into citation cards (UTF-8 safe). */
export function decodeSources(header: string | null): Source[] {
  if (!header) return [];
  try {
    const bytes = Uint8Array.from(atob(header), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return [];
  }
}

/**
 * fetch wrapper that attaches the Better Auth JWT (if signed in) so the backend
 * can derive identity from a verified token instead of a client-supplied id.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = await getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${API_URL}${path}`, { ...init, headers });
}

export interface LibraryBook {
  slug: string;
  name: string;
  passages: number;
  /** Shelf slug, assigned by the backend. Never empty — falls back to "mutafarriq". */
  category: string;
}

export interface LibraryCategory {
  slug: string;
  name: string;
  urdu: string;
  desc: string;
  books: LibraryBook[];
  book_count: number;
  passages: number;
}

export interface LibraryPassage {
  title: string;
  reference?: string;
  content: string;
}

export interface LibraryJild {
  jild: number;
  pages: number;
  passages: number;
}

export interface LibraryBookDetail {
  slug: string;
  name: string;
  category?: { slug: string; name: string; urdu: string };
  /** False for books scraped by section, which carry no printed page number. */
  has_safha: boolean;
  jilds: LibraryJild[];
  total_pages: number;
  total_passages: number;
}

export interface LibraryJildDetail {
  slug: string;
  name: string;
  has_safha: boolean;
  jild: number;
  pages: { page: number; heading: string | null; passages: number }[];
}

export interface LibraryPageDetail {
  slug: string;
  name: string;
  jild: number;
  page: number;
  heading: string | null;
  passages: LibraryPassage[];
  prev: number | null;
  next: number | null;
}

/**
 * How long a rendered library or Quran page stays cached: a week. The corpus only
 * changes when a book is ingested, and every regeneration wakes the backend and
 * the Neon compute, whose free plan allows ~400 awake hours a month. With ~11,000
 * library pages and crawlers walking them, a 5-minute window kept the database
 * awake most of the day.
 *
 * A failed read no longer gets cached as an empty shelf: at runtime getJson
 * throws instead, so Next keeps serving the last good copy of the page and tries
 * again on the next visit.
 */
export const LIBRARY_REVALIDATE = 604800;

/** Published answers: the /masla list gains entries, so it refreshes hourly. */
export const ANSWERS_REVALIDATE = 3600;

/** `next build` prerenders pages; a sleeping backend must not fail the deploy. */
const IS_BUILD = process.env.NEXT_PHASE === "phase-production-build";

class BackendUnavailableError extends Error {
  constructor(path: string) {
    super(`Backend unavailable for ${path}`);
    this.name = "BackendUnavailableError";
  }
}

/**
 * Library reads are public and unauthenticated, so they can run on the server for
 * SEO.
 *
 * They retry, because "briefly unreachable" is the normal case on a free tier
 * that spins down after 15 minutes idle and needs ~30s to wake. A 4xx is a real
 * answer and returns null. If the backend never answers, the production build
 * degrades to an empty shelf (a sleeping backend must not fail the deploy), but
 * at runtime the read throws, so the failure is never cached for a week.
 */
async function getJson<T>(
  path: string,
  { attempts = 3, revalidate = LIBRARY_REVALIDATE }: { attempts?: number; revalidate?: number } = {}
): Promise<T | null> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(`${API_URL}${path}`, {
        next: { revalidate },
        // The backend sleeps on the free tier and takes ~30s to wake, so the
        // first try is short and later ones wait out a cold start.
        signal: AbortSignal.timeout(i === 0 ? 8000 : 30000),
      });
      if (res.ok) return (await res.json()) as T;
      // A 404/400 is a real answer — retrying it just stalls the render.
      if (res.status < 500) return null;
    } catch {
      // Timeout or network error: the backend is probably still waking up.
    }
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  if (IS_BUILD) return null;
  throw new BackendUnavailableError(path);
}

export const libraryApi = {
  books: async (): Promise<LibraryBook[]> => {
    const data = await getJson<{ books: LibraryBook[] }>("/api/library/books");
    return data?.books ?? [];
  },

  categories: async (): Promise<LibraryCategory[]> => {
    const data = await getJson<{ categories: LibraryCategory[] }>(
      "/api/library/categories"
    );
    return data?.categories ?? [];
  },

  category: (slug: string) =>
    getJson<LibraryCategory>(`/api/library/categories/${encodeURIComponent(slug)}`),

  book: (slug: string) =>
    getJson<LibraryBookDetail>(`/api/library/books/${encodeURIComponent(slug)}`),

  jild: (slug: string, jild: number) =>
    getJson<LibraryJildDetail>(`/api/library/books/${encodeURIComponent(slug)}/${jild}`),

  page: (slug: string, jild: number, page: number) =>
    getJson<LibraryPageDetail>(
      `/api/library/books/${encodeURIComponent(slug)}/${jild}/${page}`
    ),
};

export interface QuranIndex {
  pages: { page: number; surah: string | null }[];
  total: number;
  surahs: { surah: string; page: number }[];
}

export interface QuranPage {
  page: number;
  surah: string | null;
  reference: string | null;
  lead: string;
  ayat: { number: number; text: string }[];
  prev: number | null;
  next: number | null;
}

export const quranApi = {
  index: () => getJson<QuranIndex>("/api/quran/pages"),
  page: (n: number) => getJson<QuranPage>(`/api/quran/pages/${n}`),
};

export interface PublicAnswer {
  slug: string;
  question: string;
  answer: string;
  sources: Source[];
  views?: number;
  created_at: string;
}

export const answersApi = {
  get: (slug: string) =>
    getJson<PublicAnswer>(`/api/answers/${encodeURIComponent(slug)}`, {
      revalidate: ANSWERS_REVALIDATE,
    }),

  list: async (limit = 60): Promise<{ slug: string; question: string; created_at: string }[]> => {
    const data = await getJson<{ answers: { slug: string; question: string; created_at: string }[] }>(
      `/api/answers?limit=${limit}`,
      { revalidate: ANSWERS_REVALIDATE }
    );
    return data?.answers ?? [];
  },

  /** Publishing is a user action, so this one is a live POST, not a cached read. */
  publish: (question: string, answer: string, sources: Source[]) =>
    fetch(`${API_URL}/api/answers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, answer, sources }),
    }),
};

/** Path to the original page a citation came from, when we know it precisely. */
export function sourceHref(s: Source): string | null {
  if (!s.slug) return null;
  if (s.jild == null || s.page == null) return `/library/${s.slug}`;
  return `/library/${s.slug}/${s.jild}/${s.page}`;
}

export const chatApi = {
  list: () => apiFetch("/api/chats"),

  create: (title = "New Chat") =>
    apiFetch("/api/chats", { method: "POST", body: JSON.stringify({ title }) }),

  rename: (chatId: string, title: string) =>
    apiFetch(`/api/chats/${chatId}/title`, { method: "PUT", body: JSON.stringify({ title }) }),

  remove: (chatId: string) => apiFetch(`/api/chats/${chatId}`, { method: "DELETE" }),

  messages: (chatId: string) => apiFetch(`/api/chats/${chatId}/messages`),

  send: (body: { content: string; chat_id: string | null }, signal?: AbortSignal) =>
    apiFetch("/chat", { method: "POST", body: JSON.stringify(body), signal }),
};

/* ────────────────────────────────────────────────────────────────────────────
   Video items — the curated pool AutoTube draws from.

   These are admin-only routes: the backend verifies the same Better Auth JWT as
   everywhere else, then checks the caller against its ADMIN_EMAILS allowlist.
   ──────────────────────────────────────────────────────────────────────────── */

export type VideoCategory = "hadith" | "tafsir" | "hikayat" | "fiqh";
export type Darja = "sahih" | "hasan" | "zaeef" | "na_maloom";

export interface VideoCitation {
  kitab?: string | null;
  jild?: string | null;
  safha?: string | null;
  hadith_no?: string | null;
  rawi?: string | null;
}

export interface SourceChunk {
  id: string;
  title: string | null;
  reference: string | null;
  content: string;
  tags: string[];
}

export interface VideoItem {
  id: string;
  category: VideoCategory;
  text_ur: string;
  text_roman: string | null;
  citation: VideoCitation;
  citation_display: string;
  citation_incomplete: boolean;
  darja: Darja | null;
  maslak_tag: string | null;
  source_chunk_ids: string[];
  status: "draft" | "approved" | "rejected";
  allow_video: boolean;
  word_count: number;
  extractor_version: string | null;
  review_note: string | null;
  created_at: string;
  /** Server's view of why this cannot be approved for video (mirrors the DB CHECK). */
  publishable_failures: string[];
  source_chunks?: SourceChunk[];
}

export interface QueueCounts {
  by_status: Record<string, number>;
  drafts_by_category: Record<string, number>;
  video_ready_by_category: Record<string, number>;
  video_ready_total: number;
  drafts_citation_incomplete: number;
}

export const videoItemsApi = {
  list: (params: {
    status?: string;
    category?: string;
    citation_incomplete?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== "") q.set(k, String(v));
    });
    return apiFetch(`/api/admin/video-items?${q.toString()}`);
  },

  update: (id: string, fields: Partial<VideoItem>) =>
    apiFetch(`/api/admin/video-items/${id}`, {
      method: "PATCH",
      body: JSON.stringify(fields),
    }),

  approve: (id: string, allowVideo: boolean) =>
    apiFetch(`/api/admin/video-items/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({ allow_video: allowVideo }),
    }),

  reject: (id: string, reviewNote: string) =>
    apiFetch(`/api/admin/video-items/${id}/reject`, {
      method: "POST",
      body: JSON.stringify({ review_note: reviewNote }),
    }),

  whoami: () => apiFetch("/api/admin/whoami"),
};

/** Publishable band for a 30-60s Short. Mirrors backend video_items.py. */
export const MIN_VIDEO_WORDS = 25;
export const MAX_VIDEO_WORDS = 160;

export function wordCount(text: string): number {
  const t = (text || "").trim();
  return t ? t.split(/\s+/).length : 0;
}

/**
 * Why "approve & allow video" is unavailable — the same four conditions the
 * database CHECK constraint enforces.
 *
 * Duplicated in the browser on purpose: the reviewer edits an item before
 * approving it, and the answer has to update as they type. The server's copy is
 * still the one that decides, and the DB constraint is what actually guarantees it.
 */
export function publishableFailures(item: {
  citation_incomplete: boolean;
  category: VideoCategory;
  darja: Darja | null;
  text_ur: string;
}): string[] {
  const fails: string[] = [];
  if (item.citation_incomplete) fails.push("citation is incomplete");
  if (item.category === "hadith" && item.darja !== "sahih" && item.darja !== "hasan") {
    fails.push("hadith grading must be sahih or hasan");
  }
  if (item.category === "fiqh") fails.push("fiqh is not served to video in v1");
  const wc = wordCount(item.text_ur);
  if (wc < MIN_VIDEO_WORDS || wc > MAX_VIDEO_WORDS) {
    fails.push(`length ${wc} words is outside ${MIN_VIDEO_WORDS}-${MAX_VIDEO_WORDS}`);
  }
  return fails;
}
