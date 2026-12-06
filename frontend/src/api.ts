const authLostTarget = new EventTarget();

function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init).then((res) => {
    if (res.status === 401) {
      authLostTarget.dispatchEvent(new Event("auth-lost"));
    }
    return res;
  });
}

export function onAuthLost(callback: () => void): () => void {
  authLostTarget.addEventListener("auth-lost", callback);
  return () => authLostTarget.removeEventListener("auth-lost", callback);
}

export async function checkAuth(): Promise<boolean> {
  try {
    const res = await fetch("/api/auth/check", { credentials: "include" });
    return res.ok;
  } catch {
    return false;
  }
}

export async function login(username: string, password: string): Promise<boolean> {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return res.ok;
}

export async function loginWithKey(key: string): Promise<boolean> {
  const res = await fetch("/api/auth/key", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  return res.ok;
}

export async function logout(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" });
}

export interface BrowseEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_image?: boolean;
  is_audio?: boolean;
  is_ebook?: boolean;
  is_comic?: boolean;
  is_markdown?: boolean;
  is_album?: boolean;
  cover_art?: string;
  size?: number;
  mtime?: number;
  file_status?: "opened" | "completed";
}

export interface Breadcrumb {
  name: string;
  path: string;
}

export interface BrowseResult {
  entries: BrowseEntry[];
  total: number;
  dir_count: number;
  file_count: number;
  page: number;
  limit: number;
  breadcrumbs: Breadcrumb[];
  letters: string[];
  thumbnails: Record<string, ThumbnailInfo | null>;
  is_music_context?: boolean;
  is_music_folder?: boolean;
  cover_art?: string;
}

export async function browse(
  path: string,
  page = 1,
  limit = 50,
  search = "",
  letter?: string,
  sort?: string,
  sortDir?: string,
  lite?: boolean
): Promise<BrowseResult> {
  const params = new URLSearchParams({ path, page: String(page), limit: String(limit) });
  if (search) params.set("search", search);
  if (letter) params.set("letter", letter);
  if (sort && sort !== "alpha") params.set("sort", sort);
  if (sortDir && sortDir !== "asc") params.set("dir", sortDir);
  if (lite) params.set("lite", "1");
  const res = await apiFetch(`/api/browse?${params}`);
  if (!res.ok) throw new Error("Browse failed");
  return res.json();
}

export interface Track {
  index: number;
  codec: string;
  lang: string;
  title: string;
}

export interface AudioTrack extends Track {
  channels: number;
}

export interface SubtitleTrack extends Track {
  bitmap: boolean;
  /** True for a sidecar .srt/.ass file next to the video (not an embedded stream) */
  external?: boolean;
}

export interface VideoTrack extends Track {
  width: number;
  height: number;
}

export interface Profile {
  name: string;
  video_bitrate?: string;
}

export interface MediaInfo {
  duration: number;
  video_tracks: VideoTrack[];
  audio_tracks: AudioTrack[];
  subtitle_tracks: SubtitleTrack[];
  profiles: Profile[];
}

export async function getMediaInfo(path: string): Promise<MediaInfo> {
  const res = await apiFetch(`/api/media/info?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error("Info failed");
  return res.json();
}

export interface StreamSession {
  session_id: string;
  playlist: string;
  media_info?: MediaInfo;
  actual_start?: number;
}

export async function startStream(
  path: string,
  profile: string,
  audioIdx: number,
  start = 0,
  subIdx?: number | null,
  replace?: string | null
): Promise<StreamSession> {
  const params = new URLSearchParams({
    path,
    profile,
    audio: String(audioIdx),
    start: String(start),
  });
  if (subIdx != null) params.set("sub", String(subIdx));
  if (replace) params.set("replace", replace);
  const res = await apiFetch(`/api/stream/start?${params}`);
  if (!res.ok) throw new Error("Stream start failed");
  return res.json();
}

export async function stopStream(sessionId: string): Promise<void> {
  const res = await apiFetch(`/api/stream/${sessionId}`, { method: "DELETE" });
  if (!res.ok) throw new Error("Stream stop failed");
}

export async function getThumbnailCandidates(
  path: string,
  count?: number
): Promise<{ candidates: (string | null)[] }> {
  const params = new URLSearchParams({ path, _t: String(Date.now()) });
  if (count) params.set("count", String(count));
  const res = await apiFetch(`/api/thumbnail/candidates?${params}`);
  if (!res.ok) throw new Error("Failed to get candidates");
  return res.json();
}

export async function selectThumbnailCandidate(
  path: string,
  index: number
): Promise<void> {
  const res = await apiFetch("/api/thumbnail/select", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, index }),
  });
  if (!res.ok) throw new Error("Failed to select candidate");
}

export async function uploadCustomThumbnail(
  path: string,
  image: File
): Promise<void> {
  const form = new FormData();
  form.append("path", path);
  form.append("image", image);
  const res = await apiFetch("/api/thumbnail/select", {
    method: "POST",
    body: form,
  });
  if (!res.ok) throw new Error("Failed to upload thumbnail");
}

export async function resetThumbnail(path: string): Promise<void> {
  const res = await apiFetch(
    `/api/thumbnail/select?path=${encodeURIComponent(path)}`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error("Failed to reset thumbnail");
}

export interface AppConfig {
  generate_on_fly: boolean;
  profiles: { name: string; video_bitrate?: string }[];
  defaults: {
    quality: string;
    audio_lang: string;
    subtitle_lang: string;
    subtitles_enabled: boolean;
    subtitle_mode: string;
    thumbnail_candidates: number;
    grid_size: string;
    page_size: number;
    root_pagination: boolean;
    book_font: string;
    book_font_weight: number;
    book_line_height: number;
  };
  music_folders: string[];
  music_profiles: { name: string; bitrate?: string }[];
}

// Config rarely changes; cache the promise so many components mounting
// at once share a single request. Reset on failure so callers can retry.
let configPromise: Promise<AppConfig> | null = null;

export function getConfig(): Promise<AppConfig> {
  if (!configPromise) {
    configPromise = (async () => {
      const res = await apiFetch("/api/config");
      if (!res.ok) throw new Error("Config fetch failed");
      return res.json();
    })().catch((err) => {
      configPromise = null;
      throw err;
    });
  }
  return configPromise;
}

export function audioUrl(path: string, profile = "Original"): string {
  return `/api/audio?path=${encodeURIComponent(path)}&profile=${encodeURIComponent(profile)}`;
}

// Ebook API
export interface EbookInfo {
  title: string;
  author: string;
  chapters: { id: string; title: string }[];
  chapter_count: number;
  toc: { title: string; href: string }[];
}

export async function getEbookInfo(path: string): Promise<EbookInfo> {
  const res = await apiFetch(`/api/ebook/info?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error("Ebook info failed");
  return res.json();
}

export async function getEbookChapter(path: string, index: number, maxWidth = 0): Promise<{ html: string; index: number }> {
  let url = `/api/ebook/chapter?path=${encodeURIComponent(path)}&index=${index}`;
  if (maxWidth > 0) url += `&maxWidth=${maxWidth}`;
  const res = await apiFetch(url);
  if (!res.ok) throw new Error("Ebook chapter failed");
  return res.json();
}

export function ebookCoverUrl(path: string): string {
  return `/api/ebook/cover?path=${encodeURIComponent(path)}`;
}

// Comic API
export interface ComicInfo {
  page_count: number;
}

export async function getComicInfo(path: string): Promise<ComicInfo> {
  const res = await apiFetch(`/api/comic/info?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error("Comic info failed");
  return res.json();
}

export function comicPageUrl(path: string, page: number, maxWidth = 0, trim = false): string {
  let url = `/api/comic/page?path=${encodeURIComponent(path)}&page=${page}`;
  if (maxWidth > 0) url += `&maxWidth=${maxWidth}`;
  if (trim) url += "&trim=1";
  return url;
}

// Ask the server to render the archive's pages at these settings in the
// background, starting from `page`. Replaces any pre-render already running.
export function prewarmComic(path: string, page: number, maxWidth = 0, trim = false): void {
  apiFetch("/api/comic/prewarm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, page, maxWidth, trim }),
  }).catch(() => {});
}

// Stop the background pre-render started with the same arguments. Sent as a beacon so it still goes out when
// the reader is being closed or the tab is going away.
export function cancelComicPrewarm(path: string, maxWidth = 0, trim = false): void {
  const body = new Blob([JSON.stringify({ path, maxWidth, trim })], { type: "application/json" });
  try {
    if (navigator.sendBeacon("/api/comic/prewarm/cancel", body)) return;
  } catch {}
  fetch("/api/comic/prewarm/cancel", { method: "POST", body, keepalive: true }).catch(() => {});
}

// PDF API
export interface PdfInfo {
  page_count: number;
  title: string;
  author: string;
}

export async function getPdfInfo(path: string): Promise<PdfInfo> {
  const res = await apiFetch(`/api/pdf/info?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error("PDF info failed");
  return res.json();
}

export function pdfPageUrl(path: string, page: number, fit = "width", width = 1200, height = 1600): string {
  return `/api/pdf/page?path=${encodeURIComponent(path)}&page=${page}&fit=${fit}&width=${width}&height=${height}`;
}

// Markdown API
export async function getMarkdownContent(path: string): Promise<{ html: string }> {
  const res = await apiFetch(`/api/markdown/content?path=${encodeURIComponent(path)}`);
  if (!res.ok) throw new Error("Markdown content failed");
  return res.json();
}

// Batch thumbnails API
export interface ThumbnailInfo { hash: string; cached: boolean; }

export async function fetchThumbnailBatch(paths: string[]): Promise<Record<string, ThumbnailInfo | null>> {
  const res = await apiFetch("/api/thumbnails/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths }),
  });
  if (!res.ok) return {};
  const data = await res.json();
  return data.thumbnails ?? {};
}

// Direct nginx URL from hash
export function thumbnailUrl(hash: string, version?: number): string {
  const base = `/thumbnails/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}.jpg`;
  return version ? `${base}?v=${version}` : base;
}

// Trigger generation of a single missing thumbnail
export async function generateThumbnail(path: string): Promise<boolean> {
  const res = await apiFetch("/api/thumbnails/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths: [path] }),
  });
  if (!res.ok) return false;
  const data = await res.json();
  return (data.generated ?? []).length > 0;
}

// Direct media file URL (served by nginx, bypasses Flask)
export function mediaUrl(path: string): string {
  return `/media/${path.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`;
}

// Compressed image API
export function compressedImageUrl(path: string, maxWidth = 1920): string {
  return `/api/image/compressed?path=${encodeURIComponent(path)}&maxWidth=${maxWidth}`;
}

// Download API
export function downloadUrl(path: string): string {
  return `/api/download?path=${encodeURIComponent(path)}`;
}

// User Data API
export async function getUserPreferences(): Promise<Record<string, unknown>> {
  const res = await apiFetch("/api/user/preferences");
  if (!res.ok) return {};
  return res.json();
}

export async function saveUserPreferences(prefs: Record<string, unknown>): Promise<void> {
  const res = await apiFetch("/api/user/preferences", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(prefs),
  });
  if (!res.ok) throw new Error("Failed to save preferences");
}

export async function getUserData(key: string): Promise<Record<string, unknown>> {
  const res = await apiFetch(`/api/user/data/${encodeURIComponent(key)}`);
  if (!res.ok) return {};
  return res.json();
}

export async function saveUserData(key: string, data: Record<string, unknown>): Promise<void> {
  const res = await apiFetch(`/api/user/data/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error("Failed to save user data");
}

// Merges only the supplied positions server-side, so positions for other
// books saved from another tab or device are never overwritten.
export async function mergeReadPositions(positions: Record<string, unknown>): Promise<void> {
  const res = await apiFetch("/api/user/data/read_positions/merge", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(positions),
  });
  if (!res.ok) throw new Error("Failed to save read positions");
}

export async function setFileStatus(path: string, status: "opened" | "completed"): Promise<void> {
  const res = await apiFetch("/api/user/file-status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, status }),
  });
  if (!res.ok) throw new Error("Failed to set file status");
}

export async function clearFileStatus(path: string): Promise<void> {
  const res = await apiFetch("/api/user/file-status", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) throw new Error("Failed to clear file status");
}

export async function migrateLocalStorage(data: Record<string, unknown>): Promise<void> {
  const res = await apiFetch("/api/user/migrate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error("Migration failed");
}

