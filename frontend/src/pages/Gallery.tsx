import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { browse, BrowseEntry, setFileStatus, downloadUrl, compressedImageUrl, mediaUrl } from "../api";
import { usePreferences } from "../hooks/usePreferences";
import { useFullscreen } from "../hooks/useFullscreen";

function isTouchDevice() {
  return "ontouchstart" in window || navigator.maxTouchPoints > 0;
}

const SETTINGS_KEY = "rc-reader-settings";
type PageDirection = "normal" | "reverse" | "horseshoe";
type PageFit = "width" | "height" | "page";

const MAX_ZOOM = 6;
// Image bounds (container coords, untransformed) plus the container size
type ContentRect = { x0: number; y0: number; x1: number; y1: number; W: number; H: number };
type PinchGesture = {
  kind: "pinch"; rect: ContentRect; startDist: number; startScale: number;
  startMid: { x: number; y: number }; startTx: number; startTy: number;
};
type PanGesture = { kind: "pan"; rect: ContentRect; startX: number; startY: number; startTx: number; startTy: number };

function loadSetting<T>(key: string, valid: T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const val = JSON.parse(raw)[key];
      if ((valid as unknown[]).includes(val)) return val as T;
    }
  } catch {}
  return fallback;
}

function saveSetting(key: string, value: string | boolean) {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const settings = raw ? JSON.parse(raw) : {};
    settings[key] = value;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

export default function Gallery() {
  const [searchParams, setSearchParams] = useSearchParams();
  const nav = useNavigate();
  const currentPath = searchParams.get("path") || "";

  const [allFiles, setAllFiles] = useState<BrowseEntry[]>([]);
  const [images, setImages] = useState<BrowseEntry[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [controlsVisible, setControlsVisible] = useState(true);
  const { supported: fullscreenSupported, isFullscreen, toggle: toggleFullscreen } = useFullscreen();
  const [isTouch] = useState(() => isTouchDevice());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pageDirection, setPageDirection] = useState<PageDirection>(() => loadSetting("pageDirection", ["normal", "reverse", "horseshoe"], "normal"));
  const [pageFit, setPageFit] = useState<PageFit>(() => loadSetting("galleryFit", ["width", "height", "page"], "page"));
  const { prefs, setPrefs } = usePreferences();
  const compressed = prefs.image_max_width > 0;
  // JPEG XL can't be shown directly (no Pillow decoder, patchy browser support):
  // always go through the server-side ffmpeg transcode, even at original size.
  const imageSrc = (p: string) =>
    compressed || /\.jxl$/i.test(p) ? compressedImageUrl(p, prefs.image_max_width) : mediaUrl(p);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const currentIndexRef = useRef(currentIndex);
  const [showImage, setShowImage] = useState(true);
  const imageLoadedRef = useRef(false);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStatusRef = useRef<string | null>(null);
  const pendingStatusValueRef = useRef<"opened" | "completed">("opened");
  const blackScreenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { currentIndexRef.current = currentIndex; }, [currentIndex]);

  // Pinch zoom (touch only). The transform is applied directly to the DOM so
  // gesture updates don't go through React renders.
  const imgRef = useRef<HTMLImageElement>(null);
  const zoomRef = useRef({ scale: 1, tx: 0, ty: 0 });
  const gestureRef = useRef<PinchGesture | PanGesture | null>(null);
  const suppressTapRef = useRef(false);
  const lastTapRef = useRef(0);

  const applyZoom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const { scale, tx, ty } = zoomRef.current;
    el.style.transform = scale === 1 && tx === 0 && ty === 0 ? "" : `translate(${tx}px, ${ty}px) scale(${scale})`;
    // While zoomed, one-finger drags pan the image instead of scrolling natively
    el.style.touchAction = scale > 1 ? "none" : "";
  }, []);

  const resetZoom = useCallback(() => {
    const z = zoomRef.current;
    // In width fit the view scrolls natively; hand any vertical pan back to scrollTop
    if (scrollRef.current && z.scale === 1 && z.ty !== 0) scrollRef.current.scrollTop -= z.ty;
    zoomRef.current = { scale: 1, tx: 0, ty: 0 };
    applyZoom();
  }, [applyZoom]);

  // Rendered image bounds in container coordinates at scale 1 (object-contain letterboxing excluded)
  const measureContent = useCallback((): ContentRect | null => {
    const c = containerRef.current?.getBoundingClientRect();
    const img = imgRef.current;
    if (!c || !img) return null;
    const b = img.getBoundingClientRect();
    const { scale: s, tx, ty } = zoomRef.current;
    // Undo the current transform to get the untransformed box
    let x0 = (b.left - c.left - tx) / s;
    let y0 = (b.top - c.top - ty) / s;
    let x1 = (b.right - c.left - tx) / s;
    let y1 = (b.bottom - c.top - ty) / s;
    if (img.naturalWidth && img.naturalHeight) {
      const bw = x1 - x0, bh = y1 - y0;
      const r = Math.min(bw / img.naturalWidth, bh / img.naturalHeight);
      const cw = img.naturalWidth * r, ch = img.naturalHeight * r;
      x0 += (bw - cw) / 2; x1 = x0 + cw;
      y0 += (bh - ch) / 2; y1 = y0 + ch;
    }
    return { x0, y0, x1, y1, W: c.width, H: c.height };
  }, []);

  const setZoom = useCallback((scale: number, tx: number, ty: number, r: ContentRect) => {
    // Keep the image covering the viewport on each axis; center it when it's smaller
    const cw = (r.x1 - r.x0) * scale, ch = (r.y1 - r.y0) * scale;
    tx = cw <= r.W ? r.W / 2 - scale * (r.x0 + r.x1) / 2 : Math.min(-scale * r.x0, Math.max(r.W - scale * r.x1, tx));
    ty = ch <= r.H ? r.H / 2 - scale * (r.y0 + r.y1) / 2 : Math.min(-scale * r.y0, Math.max(r.H - scale * r.y1, ty));
    zoomRef.current = { scale, tx, ty };
    applyZoom();
  }, [applyZoom]);

  // Flush pending file status on unmount so the last viewed image is still marked
  useEffect(() => {
    return () => {
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      const p = pendingStatusRef.current;
      if (p) {
        // Use sendBeacon so the request isn't cancelled by unmount
        navigator.sendBeacon(
          "/api/user/file-status",
          new Blob([JSON.stringify({ path: p, status: pendingStatusValueRef.current })], { type: "application/json" })
        );
      }
    };
  }, []);

  // Load all media files from the parent directory,
  // respecting any active filters from the browse page
  useEffect(() => {
    if (!currentPath) return;
    const parentDir = currentPath.substring(0, currentPath.lastIndexOf("/")) || "/";
    let search = "";
    let letter: string | undefined;
    let sort: string | undefined;
    let sortDir: string | undefined;
    try {
      const raw = sessionStorage.getItem("rc-dir-state");
      if (raw) {
        const saved = JSON.parse(raw)[parentDir];
        if (saved) {
          search = saved.search || "";
          letter = saved.letter || undefined;
          sort = saved.sort || undefined;
          sortDir = saved.sortDir || undefined;
        }
      }
    } catch {}
    setLoading(true);
    browse(parentDir, 1, 0, search, letter, sort, sortDir, true)
      .then((data) => {
        const files = data.entries.filter((e) => !e.is_dir);
        setAllFiles(files);
        const imgs = files.filter((e) => e.is_image);
        setImages(imgs);
        const idx = imgs.findIndex((e) => e.path === currentPath);
        setCurrentIndex(idx >= 0 ? idx : 0);
      })
      .catch(() => setError("Failed to load directory"))
      .finally(() => setLoading(false));
  }, []);

  // Sync URL when currentIndex changes
  useEffect(() => {
    if (images.length === 0) return;
    const img = images[currentIndex];
    if (img && img.path !== currentPath) {
      setSearchParams({ path: img.path }, { replace: true });
    }
    // Debounce setFileStatus so rapid navigation doesn't flood connections
    if (img) {
      pendingStatusRef.current = img.path;
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      const isLast = currentIndex === images.length - 1;
      pendingStatusValueRef.current = isLast ? "completed" : "opened";
      statusTimerRef.current = setTimeout(() => {
        const p = pendingStatusRef.current;
        if (p) {
          setFileStatus(p, pendingStatusValueRef.current).catch(() => {});
          pendingStatusRef.current = null;
        }
      }, 300);
    }
    return () => {
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    };
  }, [currentIndex, images]);

  useEffect(() => { resetZoom(); }, [currentIndex, images, pageFit, resetZoom]);

  // Reset scroll position and start black-screen timer on image change
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    imageLoadedRef.current = false;
    if (blackScreenTimer.current) clearTimeout(blackScreenTimer.current);
    // After 300ms, if image hasn't loaded yet, hide old image (show black)
    blackScreenTimer.current = setTimeout(() => {
      if (!imageLoadedRef.current) setShowImage(false);
    }, 300);
    return () => {
      if (blackScreenTimer.current) clearTimeout(blackScreenTimer.current);
    };
  }, [currentIndex, images, prefs.image_max_width]);

  // Preload adjacent images (cancel old preloads on re-run/unmount)
  useEffect(() => {
    if (images.length === 0) return;
    const preloads: HTMLImageElement[] = [];
    for (const offset of [-1, 1]) {
      const idx = currentIndex + offset;
      if (idx >= 0 && idx < images.length) {
        const path = images[idx].path;
        const url = imageSrc(path);
        const img = new Image();
        img.src = url;
        preloads.push(img);
      }
    }
    return () => {
      for (const img of preloads) img.src = "";
    };
  }, [currentIndex, images, prefs.image_max_width]);

  const goTo = useCallback(
    (delta: number) => {
      // Navigate within all files (images + videos) in directory order
      const idx = currentIndexRef.current;
      const currentImage = images[idx];
      if (!currentImage) return;
      const allIdx = allFiles.findIndex((e) => e.path === currentImage.path);
      if (allIdx < 0) return;
      const nextAllIdx = allIdx + delta;
      if (nextAllIdx < 0 || nextAllIdx >= allFiles.length) return;
      const nextEntry = allFiles[nextAllIdx];
      if (nextEntry.is_image) {
        // Find index in images array
        const nextImgIdx = images.findIndex((e) => e.path === nextEntry.path);
        if (nextImgIdx >= 0) {
          currentIndexRef.current = nextImgIdx;
          setCurrentIndex(nextImgIdx);
        }
      } else if (nextEntry.is_audio) {
        nav(`/audio?path=${encodeURIComponent(nextEntry.path)}`, { replace: true });
      } else {
        // Navigate to video player
        nav(`/play?path=${encodeURIComponent(nextEntry.path)}`, { replace: true });
      }
    },
    [images, allFiles, nav]
  );

  // Desktop: auto-hide controls on mouse move
  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      if (!settingsOpen) setControlsVisible(false);
    }, 500);
  }, [settingsOpen]);

  // Show controls on mount
  useEffect(() => {
    if (isTouch) {
      // On mobile, start with controls hidden — tap center to show
      setControlsVisible(false);
    } else {
      showControls();
    }
  }, [showControls, isTouch]);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (isTouch) return;
    const overControls = (e.target as HTMLElement).closest("[data-controls]");
    setControlsVisible(true);
    if (overControls) {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    } else {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      hideTimerRef.current = setTimeout(() => {
        if (!settingsOpen) setControlsVisible(false);
      }, 500);
    }
  }, [isTouch, settingsOpen]);

  const handleMouseLeave = useCallback(() => {
    if (!isTouch && !settingsOpen) {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      setControlsVisible(false);
    }
  }, [isTouch, settingsOpen]);

  // Keep controls visible while settings open
  useEffect(() => {
    if (settingsOpen) {
      setControlsVisible(true);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    }
  }, [settingsOpen]);

  // Mobile: pinch to zoom, one-finger pan while zoomed.
  // React registers touch listeners as passive, so attach natively to be able to preventDefault.
  const ready = !loading && !error && images.length > 0;
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isTouch || !ready) return;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const mid = (t: TouchList) => {
      const c = el.getBoundingClientRect();
      return { x: (t[0].clientX + t[1].clientX) / 2 - c.left, y: (t[0].clientY + t[1].clientY) / 2 - c.top };
    };

    const onStart = (e: TouchEvent) => {
      if ((e.target as HTMLElement).closest("[data-controls]")) return;
      const z = zoomRef.current;
      if (e.touches.length === 2) {
        const rect = measureContent();
        if (!rect) return;
        e.preventDefault();
        gestureRef.current = {
          kind: "pinch", rect, startDist: dist(e.touches), startScale: z.scale, startMid: mid(e.touches), startTx: z.tx, startTy: z.ty,
        };
        suppressTapRef.current = true;
      } else if (e.touches.length === 1) {
        suppressTapRef.current = false;
        if (z.scale > 1) {
          const rect = measureContent();
          if (!rect) return;
          gestureRef.current = {
            kind: "pan", rect, startX: e.touches[0].clientX, startY: e.touches[0].clientY, startTx: z.tx, startTy: z.ty,
          };
        }
      }
    };

    const onMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === "pinch" && e.touches.length >= 2) {
        e.preventDefault();
        const m = mid(e.touches);
        const scale = Math.min(MAX_ZOOM, Math.max(1, g.startScale * dist(e.touches) / g.startDist));
        // Keep the point under the fingers fixed while scaling, then follow the fingers
        const k = scale / g.startScale;
        setZoom(scale, m.x - k * (g.startMid.x - g.startTx), m.y - k * (g.startMid.y - g.startTy), g.rect);
      } else if (g.kind === "pan" && e.touches.length === 1) {
        e.preventDefault();
        const dx = e.touches[0].clientX - g.startX, dy = e.touches[0].clientY - g.startY;
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) suppressTapRef.current = true;
        setZoom(zoomRef.current.scale, g.startTx + dx, g.startTy + dy, g.rect);
      }
    };

    const onEnd = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === "pinch" && e.touches.length === 1) {
        // Lifting one finger continues as a pan with the other
        const z = zoomRef.current;
        gestureRef.current = {
          kind: "pan", rect: g.rect, startX: e.touches[0].clientX, startY: e.touches[0].clientY, startTx: z.tx, startTy: z.ty,
        };
        return;
      }
      if (e.touches.length === 0) {
        gestureRef.current = null;
        if (zoomRef.current.scale < 1.05) resetZoom();
        // The click that follows touchend (if any) fires synchronously, so this
        // only clears the guard for later mouse clicks on hybrid devices
        setTimeout(() => { suppressTapRef.current = false; }, 400);
      }
    };

    el.addEventListener("touchstart", onStart, { passive: false });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [isTouch, ready, measureContent, setZoom, resetZoom]);

  // Mobile: tap zones — direction-aware
  const handleTap = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isTouch) return;
      // Don't handle taps on the overlay controls themselves
      if ((e.target as HTMLElement).closest("[data-controls]")) return;
      // Ignore the click that can follow a pinch or pan
      if (suppressTapRef.current) return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      // While zoomed the wide page-turn zones are off (so taps while panning don't
      // turn the page) — except narrow strips along the left/right edges, where the
      // arrow buttons live, which still turn the page even with the overlay hidden.
      // Elsewhere, tap toggles controls and double-tap resets zoom.
      if (zoomRef.current.scale > 1) {
        const strip = Math.max(48, rect.width * 0.12);
        if (x < strip || x > rect.width - strip) {
          lastTapRef.current = 0;
          if (pageDirection === "horseshoe") goTo(1);
          else goTo((x < strip) === (pageDirection === "reverse") ? 1 : -1);
          return;
        }
        const now = Date.now();
        setControlsVisible((v) => !v);
        if (now - lastTapRef.current < 300) {
          lastTapRef.current = 0;
          resetZoom();
        } else {
          lastTapRef.current = now;
        }
        return;
      }

      if (pageDirection === "horseshoe") {
        // 3x3 grid: top row=next, middle(left=next, center=toggle, right=next), bottom(left=next, center=prev, right=next)
        const col = x < rect.width / 3 ? 0 : x > (rect.width * 2) / 3 ? 2 : 1;
        const row = y < rect.height * 0.3 ? 0 : y > rect.height * 0.7 ? 2 : 1;
        if (row === 1 && col === 1) {
          setControlsVisible((v) => !v);
        } else if (row === 2 && col === 1) {
          goTo(-1); // bottom center = prev
        } else {
          goTo(1); // everything else = next
        }
      } else {
        const third = rect.width / 3;
        const leftDelta = pageDirection === "reverse" ? 1 : -1;
        const rightDelta = pageDirection === "reverse" ? -1 : 1;
        if (x < third) {
          goTo(leftDelta);
        } else if (x > third * 2) {
          goTo(rightDelta);
        } else {
          setControlsVisible((v) => !v);
        }
      }
    },
    [isTouch, goTo, pageDirection, resetZoom]
  );

  // Close settings on outside click
  useEffect(() => {
    if (!settingsOpen) return;
    const handler = (e: Event) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("touchstart", handler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("touchstart", handler);
    };
  }, [settingsOpen]);

  // Keyboard navigation
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if ((e.target as HTMLElement).closest("input, select, textarea")) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); goTo(pageDirection === "reverse" ? 1 : -1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); goTo(pageDirection === "reverse" ? -1 : 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); goTo(pageDirection === "horseshoe" ? 1 : -1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); goTo(pageDirection === "horseshoe" ? -1 : 1); }
      else if (e.key === "Escape") goBack();
      else if (e.key === "f") toggleFullscreen();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [goTo, nav, showControls, pageDirection]);

  const currentImage = images[currentIndex];
  // Determine prev/next based on position in allFiles (not just images)
  const allIdx = currentImage ? allFiles.findIndex((e) => e.path === currentImage.path) : -1;
  const hasPrev = allIdx > 0;
  const hasNext = allIdx >= 0 && allIdx < allFiles.length - 1;

  function goBack() {
    const parentDir = currentPath.substring(0, currentPath.lastIndexOf("/")) || "/";
    const params = new URLSearchParams({ path: parentDir });
    try {
      const raw = sessionStorage.getItem("rc-dir-state");
      if (raw) {
        const saved = JSON.parse(raw)[parentDir];
        if (saved) {
          if (saved.page > 1) params.set("page", String(saved.page));
          if (saved.search) params.set("search", saved.search);
          if (saved.letter) params.set("letter", saved.letter);
          if (saved.sort) params.set("sort", saved.sort);
          if (saved.sortDir) params.set("dir", saved.sortDir);
        }
      }
    } catch {}
    nav(`/?${params}`);
  }

  if (loading) {
    return (
      <div className="fixed inset-0 bg-black flex items-center justify-center">
        <div className="text-gray-400">Loading...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="fixed inset-0 bg-black flex flex-col items-center justify-center gap-4">
        <div className="text-gray-400">{error}</div>
        <button
          onClick={goBack}
          className="text-gray-300 hover:text-white border border-gray-700 rounded px-4 py-2 transition-colors cursor-pointer"
        >
          Back
        </button>
      </div>
    );
  }

  if (images.length === 0) {
    return (
      <div className="fixed inset-0 bg-black flex flex-col items-center justify-center gap-4">
        <div className="text-gray-400">No images in this directory</div>
        <button
          onClick={goBack}
          className="text-gray-300 hover:text-white border border-gray-700 rounded px-4 py-2 transition-colors cursor-pointer"
        >
          Back
        </button>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`fixed inset-0 bg-black flex flex-col select-none overflow-hidden ${!isTouch && !controlsVisible ? "cursor-none" : ""}`}
      // Disable the browser's double-tap gesture so quick successive taps (e.g. tap the
      // edge to reveal the arrows, then tap an arrow) each produce a click
      style={{ touchAction: "manipulation" }}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onClick={handleTap}
    >
      {/* Top bar */}
      <div
        data-controls
        className={`absolute top-0 left-0 right-0 z-20 px-5 py-5 pt-[max(1.25rem,calc(env(safe-area-inset-top)+1rem))] bg-gradient-to-b from-black/90 via-black/60 to-transparent transition-opacity duration-300 ${controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        style={{ paddingBottom: "3rem" }}
      >
        <div className="flex items-center gap-4">
          <button
            onClick={goBack}
            className="text-gray-300 hover:text-white transition-colors shrink-0 cursor-pointer"
          >
            <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </button>
          <div className="flex-1" />
          <div className="text-sm text-gray-200 truncate max-w-[50%]">
            {currentImage?.name}
          </div>
          {allFiles.length > 1 && allIdx >= 0 && (
            <div className="text-sm text-gray-200 tabular-nums whitespace-nowrap">
              {allIdx + 1} / {allFiles.length}
            </div>
          )}
          {/* Download */}
          {currentImage && (
            <a
              href={downloadUrl(currentImage.path)}
              className="text-white/80 hover:text-white transition-colors cursor-pointer"
              title="Download"
              onClick={(e) => e.stopPropagation()}
            >
              <svg className="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14M5 12l7 7 7-7" />
                <path strokeLinecap="round" d="M5 20h14" />
              </svg>
            </a>
          )}
          {/* Settings gear */}
          <div className="relative shrink-0 flex items-center" ref={settingsRef}>
            <button
              onClick={() => setSettingsOpen((v) => !v)}
              className="text-white/80 hover:text-white transition-colors cursor-pointer"
              title="Settings"
            >
              <svg className="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
            </button>
            {settingsOpen && (
              <div
                data-controls
                className="absolute top-full mt-2 right-0 bg-gray-900 border border-gray-700 sm:rounded-l-xl sm:rounded-r-xl rounded-lg shadow-2xl p-4 w-64"
              >
                <label className="text-xs text-gray-400 mb-1 block">Page fit</label>
                <div className="flex gap-1 mb-3">
                  {(["width", "height", "page"] as const).map((fit) => (
                    <button
                      key={fit}
                      onClick={() => { setPageFit(fit); saveSetting("galleryFit", fit); }}
                      className={`flex-1 px-2 py-1 text-xs rounded cursor-pointer ${
                        pageFit === fit
                          ? "bg-blue-600 text-white"
                          : "bg-gray-700 text-gray-300"
                      }`}
                    >
                      {fit[0].toUpperCase() + fit.slice(1)}
                    </button>
                  ))}
                </div>
                <label className="text-xs text-gray-400 mb-1 block">Page direction</label>
                <div className="flex gap-1 mb-3">
                  {(["normal", "reverse", "horseshoe"] as const).map((dir) => (
                    <button
                      key={dir}
                      onClick={() => { setPageDirection(dir); saveSetting("pageDirection", dir); }}
                      className={`flex-1 px-2 py-1 text-xs rounded cursor-pointer ${
                        pageDirection === dir
                          ? "bg-blue-600 text-white"
                          : "bg-gray-700 text-gray-300"
                      }`}
                    >
                      {dir[0].toUpperCase() + dir.slice(1)}
                    </button>
                  ))}
                </div>
                <label className="text-xs text-gray-400 mb-1 block">Image quality</label>
                <select
                  value={prefs.image_max_width}
                  onChange={(e) => setPrefs({ image_max_width: Number(e.target.value) })}
                  className="w-full bg-gray-700 text-gray-200 text-xs rounded px-2 py-1.5 cursor-pointer"
                >
                  <option value={0}>Original</option>
                  <option value={426}>240p (426px)</option>
                  <option value={640}>360p (640px)</option>
                  <option value={854}>480p (854px)</option>
                  <option value={1280}>720p (1280px)</option>
                  <option value={1920}>1080p (1920px)</option>
                  <option value={2560}>1440p (2560px)</option>
                </select>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Loading spinner */}
      {!showImage && (
        <div className="absolute inset-0 z-[5] flex items-center justify-center">
          <div className="w-10 h-10 border-4 border-white/20 border-t-white/80 rounded-full animate-spin" />
        </div>
      )}

      {/* Image area */}
      {currentImage && (
        <div ref={scrollRef} className={`absolute inset-0 flex ${pageFit === "width" ? "items-start overflow-y-auto" : "items-center"} justify-center`} style={{ paddingTop: "env(safe-area-inset-top)", transformOrigin: "0 0" }}>
          <img
            ref={imgRef}
            src={imageSrc(currentImage.path)}
            alt={currentImage.name}
            className={pageFit === "width" ? "w-full h-auto" : pageFit === "height" ? "h-full w-auto" : "w-full h-full object-contain"}
            style={showImage ? undefined : { visibility: "hidden" }}
            draggable={false}
            onLoad={() => {
              imageLoadedRef.current = true;
              if (blackScreenTimer.current) clearTimeout(blackScreenTimer.current);
              setShowImage(true);
            }}
          />
        </div>
      )}

      {/* Left arrow */}
      {hasPrev && (
        <button
          data-controls
          onClick={() => goTo(-1)}
          className={`absolute left-0 top-14 bottom-0 w-12 z-10 flex items-center justify-center transition-opacity duration-300 cursor-pointer ${controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        >
          <div className="bg-black/50 rounded-full p-2">
            <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </div>
        </button>
      )}

      {/* Right arrow */}
      {hasNext && (
        <button
          data-controls
          onClick={() => goTo(1)}
          className={`absolute right-0 top-14 bottom-0 w-12 z-10 flex items-center justify-center transition-opacity duration-300 cursor-pointer ${controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        >
          <div className="bg-black/50 rounded-full p-2">
            <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </div>
        </button>
      )}

      {/* Fullscreen button (hidden where the Fullscreen API is unavailable, e.g. iOS) */}
      {fullscreenSupported && (
        <button
          data-controls
          onClick={toggleFullscreen}
          className={`absolute bottom-4 right-4 z-10 transition-opacity duration-300 cursor-pointer ${controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        >
          <div className="bg-black/50 rounded-full p-2">
            {isFullscreen ? (
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5M15 15l5.25 5.25" />
              </svg>
            ) : (
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9M20.25 20.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
              </svg>
            )}
          </div>
        </button>
      )}
    </div>
  );
}
