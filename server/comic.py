import os
import re
import select
import socket
import hashlib
import logging
import threading
import time
import zipfile
from collections import OrderedDict
from flask import Blueprint, request, jsonify, send_file, session
from flask import current_app
from io import BytesIO

from offload import BUSY, run_blocking, singleflight
from jxl import is_jxl, jxl_to_jpeg

comic_bp = Blueprint("comic", __name__)
log = logging.getLogger(__name__)

CACHE_DIR = os.environ.get("MEDIA_CACHE_DIR", "/cache/thumbnails")
COMIC_PAGE_CACHE_SUBDIR = "comic_pages"


def _comic_cache_path(abs_path, page, max_width=0, trim=False):
    """Build a nested cache path for an extracted comic page, including file mtime for invalidation."""
    mtime = os.path.getmtime(abs_path)
    key = f"{abs_path}|{page}|{mtime}|{max_width}"
    if trim:
        key += "|trim-all"
    h = hashlib.sha256(key.encode()).hexdigest()
    cache_dir = os.path.join(CACHE_DIR, COMIC_PAGE_CACHE_SUBDIR, h[:2], h[2:4])
    return os.path.join(cache_dir, f"{h}")

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".jxl"}

# In-process LRU cache of archive page lists, keyed by abs_path -> (mtime, names).
# Avoids re-opening and re-scanning the archive on every page request.
_PAGE_LIST_CACHE = OrderedDict()
_PAGE_LIST_CACHE_MAX = 64


def _resolve_path(root, rel_path):
    abs_path = os.path.realpath(os.path.join(root, rel_path.lstrip("/")))
    if not abs_path.startswith(os.path.realpath(root) + os.sep):
        return None
    return abs_path


def _natural_sort_key(s):
    return [int(c) if c.isdigit() else c.lower() for c in re.split(r'(\d+)', s)]


def _get_comic_pages(abs_path):
    """Return sorted list of image filenames inside the archive (cached by mtime)."""
    mtime = os.path.getmtime(abs_path)
    cached = _PAGE_LIST_CACHE.get(abs_path)
    if cached and cached[0] == mtime:
        _PAGE_LIST_CACHE.move_to_end(abs_path)
        return cached[1]

    def scan():
        ext = os.path.splitext(abs_path)[1].lower()
        names = []
        if ext in (".cbz", ".zip"):
            with zipfile.ZipFile(abs_path, "r") as zf:
                for name in zf.namelist():
                    if os.path.splitext(name)[1].lower() in IMAGE_EXTS and not os.path.basename(name).startswith("."):
                        names.append(name)
        elif ext == ".cbr":
            import rarfile
            with rarfile.RarFile(abs_path, "r") as rf:
                for name in rf.namelist():
                    if os.path.splitext(name)[1].lower() in IMAGE_EXTS and not os.path.basename(name).startswith("."):
                        names.append(name)
        names.sort(key=_natural_sort_key)
        return names

    names = run_blocking(scan)
    _PAGE_LIST_CACHE[abs_path] = (mtime, names)
    while len(_PAGE_LIST_CACHE) > _PAGE_LIST_CACHE_MAX:
        _PAGE_LIST_CACHE.popitem(last=False)
    return names


def _read_comic_page(abs_path, page_name):
    """Read a single page image from the archive."""
    ext = os.path.splitext(abs_path)[1].lower()

    if ext in (".cbz", ".zip"):
        with zipfile.ZipFile(abs_path, "r") as zf:
            return zf.read(page_name)
    elif ext == ".cbr":
        import rarfile
        with rarfile.RarFile(abs_path, "r") as rf:
            return rf.read(page_name)
    return None


@comic_bp.route("/info")
def comic_info():
    config = current_app.config["MEDIA"]
    root = config["media"]["root"]
    path = request.args.get("path", "")
    abs_path = _resolve_path(root, path)
    if not abs_path or not os.path.isfile(abs_path):
        return jsonify({"error": "not found"}), 404

    pages = _get_comic_pages(abs_path)
    return jsonify({"page_count": len(pages)})


# Margin trimming: a pixel is "white" at or above TRIM_WHITE_LEVEL (0-255 luma),
# and a row/column counts as blank while fewer than TRIM_LINE_INK_FRACTION of its
# pixels are darker than that. The tolerance keeps JPEG noise and scanner specks
# in the margin from stopping the trim.
TRIM_WHITE_LEVEL = 235
TRIM_LINE_INK_FRACTION = 0.005


def _content_span(line_ink):
    """Given per-row (or per-column) ink levels (0-255), return the (start, end)
    span left after dropping blank lines from both ends, or None if all blank."""
    limit = 255 * TRIM_LINE_INK_FRACTION
    start = 0
    while start < len(line_ink) and line_ink[start] < limit:
        start += 1
    if start == len(line_ink):
        return None
    end = len(line_ink)
    while line_ink[end - 1] < limit:
        end -= 1
    return start, end


def _white_margin_box(img):
    """Return the (left, top, right, bottom) crop box of the content in img,
    i.e. the image with its white margins excluded. Returns None when there is
    nothing to trim (no margin, or an entirely blank page)."""
    from PIL import Image as PILImage
    probe = img
    if probe.mode in ("RGBA", "LA", "La", "RGBa") or (probe.mode == "P" and "transparency" in probe.info):
        # Treat transparency as white.
        rgba = probe.convert("RGBA")
        probe = PILImage.alpha_composite(PILImage.new("RGBA", rgba.size, "white"), rgba)
    if probe.mode != "L":
        probe = probe.convert("RGB").convert("L")
    ink = probe.point(lambda p: 255 if p < TRIM_WHITE_LEVEL else 0)
    # Box-averaging each row down to one pixel gives its ink fraction (0-255).
    rows = _content_span(ink.resize((1, ink.height), PILImage.BOX).tobytes())
    if rows is None:
        return None  # blank page — leave it alone
    top, bottom = rows
    # Measure columns within the kept rows only, so tall blank margins don't
    # dilute a column's ink fraction.
    ink = ink.crop((0, top, ink.width, bottom))
    cols = _content_span(ink.resize((ink.width, 1), PILImage.BOX).tobytes())
    if cols is None:
        return None
    left, right = cols
    if (left, top, right, bottom) == (0, 0, img.width, img.height):
        return None
    return left, top, right, bottom


def _resize_image_data(data, max_width, quality=85, trim=False):
    """Re-encode image data as JPEG, downscaled if wider than max_width (when
    that is > 0) and with white margins cropped off all four sides when trim is set."""
    from PIL import Image as PILImage
    img = PILImage.open(BytesIO(data))
    if img.format == "JPEG" and 0 < max_width < img.width:
        # Let libjpeg downscale while decoding (1/2, 1/4 or 1/8, never below
        # the size asked for): several times faster than decoding a large scan
        # in full only to shrink it. Trimming keeps extra pixels in hand since
        # the crop narrows the page before the final resize.
        want = max_width * 2 if trim else max_width
        img.draft(None, (want, max(1, round(img.height * want / img.width))))
    if trim:
        box = _white_margin_box(img)
        if box:
            img = img.crop(box)
    if 0 < max_width < img.width:
        ratio = max_width / img.width
        new_size = (max_width, round(img.height * ratio))
        img = img.resize(new_size, PILImage.LANCZOS, reducing_gap=3.0)
    # JPEG only supports L, RGB, CMYK, YCbCr. Convert anything else (RGBA, LA, P, I, F, 1, ...)
    # to RGB so the save call doesn't raise "cannot write mode X as JPEG". A few premultiplied
    # modes (La, RGBa) can't go straight to RGB — route them through LA / RGBA first.
    if img.mode not in ("L", "RGB", "CMYK", "YCbCr"):
        try:
            img = img.convert("RGB")
        except (ValueError, OSError):
            intermediate = "LA" if img.mode == "La" else "RGBA"
            img = img.convert(intermediate).convert("RGB")
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def _write_cache_atomic(cache_path, data):
    """Write a cache file via tmp+rename so a concurrent exists-check can
    never see (and then serve forever) a half-written file."""
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        tmp = cache_path + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.rename(tmp, cache_path)
    except OSError:
        pass


_MIME_MAP = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
             ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp"}

# Page URLs are stable for a given archive, so let the browser keep them:
# without this every revisit of a page is a fresh request to the server.
PAGE_MAX_AGE = 86400


class _RenderGate:
    """Caps how many pages render at once.

    Without a cap, flipping quickly through pages that aren't cached yet
    starts a full-size decode for every page passed; they all run at once,
    each slower for it, and the page actually on screen waits behind them.

    Page requests are served newest first, so the page the reader is on now
    is the next to get a slot; the background pre-render only gets a slot
    when no page request is waiting. A page request whose client hangs up
    while it waits leaves the queue (checked every GONE_POLL_S) instead of
    sitting in it until its turn comes.
    """

    GONE_POLL_S = 0.25

    def __init__(self, slots):
        self.free = slots
        self.waiters = []     # page requests, newest last
        self.background = []  # pre-render workers, oldest first
        self.lock = threading.Lock()

    def acquire(self, gone=None, background=False):
        """Wait for a slot. Returns False, without a slot, if gone() turns
        true first."""
        with self.lock:
            if self.free > 0:
                self.free -= 1
                return True
            ev = threading.Event()
            queue = self.background if background else self.waiters
            queue.append(ev)
        while not ev.wait(self.GONE_POLL_S):
            if gone and gone():
                with self.lock:
                    if ev in queue:
                        queue.remove(ev)
                        return False
                # The slot was handed over just as the client left: pass it on.
                self.release()
                return False
        return True

    def release(self):
        with self.lock:
            if self.waiters:
                self.waiters.pop().set()
            elif self.background:
                self.background.pop(0).set()
            else:
                self.free += 1


_render_gate = _RenderGate(max(2, min(4, (os.cpu_count() or 2) - 1)))

# Result of a render that was skipped because whoever asked for it had gone.
_ABANDONED = object()


def _client_gone_check():
    """Return a function telling whether this request's client has hung up
    (the reader moved on and the browser aborted the image request)."""
    sock = request.environ.get("gunicorn.socket")
    if sock is None:
        return None
    raw = getattr(sock, "_sock", sock)  # gevent wraps the real socket

    def gone():
        try:
            # The request has been read in full and nothing more is sent on
            # this connection, so "readable" can only mean it was closed.
            if not select.select([raw], [], [], 0)[0]:
                return False
            return raw.recv(1, socket.MSG_PEEK) == b""
        except (BlockingIOError, InterruptedError):
            return False
        except (OSError, ValueError):
            return True
    return gone


def _page_target(abs_path, page, page_name, max_width, trim):
    """Return (cache_file, mimetype, transcode) for a page at the given settings."""
    # When resizing, always output JPEG. JPEG XL pages are transcoded even at
    # full size: browsers can't be relied on to decode JXL and Pillow can't
    # either, so ffmpeg (libjxl) handles the decode (near-lossless at full size).
    # Trimming white margins also re-encodes, since the crop changes the pixels.
    if max_width > 0 or is_jxl(page_name) or trim:
        return _comic_cache_path(abs_path, page, max_width, trim) + ".jpg", "image/jpeg", True
    ext = os.path.splitext(page_name)[1].lower()
    return _comic_cache_path(abs_path, page) + ext, _MIME_MAP.get(ext, "image/jpeg"), False


def _ensure_page(abs_path, page, page_name, max_width, trim, want_data=True, gone=None,
                 background=False):
    """Make sure the page is in the on-disk cache, rendering it if needed.

    Returns (cache_file, mimetype, data). data is the page bytes when this call
    (or a concurrent one) produced them, None when the cache file already
    existed, and False when the page could not be read. Concurrent callers for
    the same page share one render.

    gone, if given, reports whether the caller has stopped waiting; a render
    that hasn't started by then is skipped and data is _ABANDONED.

    background marks the pre-render: it only gets a render slot when no page
    request is waiting for one, and it skips a page that is already being
    rendered (data is then None).
    """
    cached, mime, transcode = _page_target(abs_path, page, page_name, max_width, trim)
    if os.path.exists(cached):
        return cached, mime, None

    def produce():
        if background:
            # The caller below already holds a slot.
            return render()
        global _foreground_renders
        # Counted only while this request is actually waiting on a slot or
        # rendering, so a request whose client has gone can't keep the
        # pre-render paused.
        with _foreground_lock:
            _foreground_renders += 1
        try:
            if not _render_gate.acquire(gone):
                return _ABANDONED
            try:
                if gone and gone():
                    return _ABANDONED
                return render()
            finally:
                _render_gate.release()
        finally:
            with _foreground_lock:
                _foreground_renders -= 1

    def render():
        if os.path.exists(cached):
            if not want_data:
                return None
            with open(cached, "rb") as f:
                return f.read()
        # Archive decompression and the PIL decode+LANCZOS resize are
        # CPU-bound — keep them off the event loop.
        raw = run_blocking(_read_comic_page, abs_path, page_name)
        if raw is None:
            return False
        if transcode:
            quality = 85 if max_width > 0 else 95
            if is_jxl(page_name) and not trim:
                # ffmpeg subprocess: cooperative under gevent, no offload needed.
                raw = jxl_to_jpeg(raw, max_width, quality=quality)
            else:
                if is_jxl(page_name):
                    # Decode at full size first; Pillow then trims and resizes.
                    raw = jxl_to_jpeg(raw, 0, quality=95)
                    if raw is None:
                        return False
                raw = run_blocking(_resize_image_data, raw, max_width, quality, trim)
            if raw is None:
                return False
        _write_cache_atomic(cached, raw)
        return raw

    if background:
        # Take the slot before claiming the page, so a page request for the
        # same page never ends up waiting on a pre-render that is itself
        # waiting behind page requests. And never wait on someone else's
        # render while holding the slot (that render may need it): a page
        # already being rendered is left to whoever is doing it.
        _render_gate.acquire(background=True)
        try:
            data = singleflight(("comic_page", cached), produce, wait=False)
        finally:
            _render_gate.release()
        return cached, mime, (None if data is BUSY else data)

    while True:
        data = singleflight(("comic_page", cached), produce)
        # A caller that shared a render someone else abandoned still wants
        # the page: go again.
        if data is not _ABANDONED or (gone and gone()):
            return cached, mime, data


# --- Background pre-rendering -------------------------------------------------
# Opening an archive starts one job that walks its pages and renders each at
# the reader's current settings into the page cache, so flipping pages serves
# ready-made files instead of decoding and resizing a large image per request.
# One job per user: opening another archive (or closing the reader) stops it.

PREWARM_WORKERS = 2

# Pages being rendered for a request right now. The background job waits while
# this is non-zero, so the page the reader is waiting on gets the CPU.
_foreground_renders = 0
_foreground_lock = threading.Lock()


def _prewarm_order(cursor, n, direction):
    """Yield page indexes working outward from cursor: two in the direction
    the reader is moving for every one the other way."""
    yield cursor
    fwd = back = 1
    while True:
        more_fwd = 0 <= cursor + direction * fwd < n
        more_back = 0 <= cursor - direction * back < n
        if not more_fwd and not more_back:
            return
        for _ in range(2):
            p = cursor + direction * fwd
            if 0 <= p < n:
                yield p
            fwd += 1
        if more_back:
            yield cursor - direction * back
        back += 1


class _PrewarmJob:
    def __init__(self, abs_path, pages, max_width, trim, cursor):
        self.abs_path = abs_path
        self.pages = pages
        self.max_width = max_width
        self.trim = trim
        self.cursor = cursor  # page the reader is on; work continues from here
        self.direction = 1    # which way the reader last moved
        self.cancelled = False
        self.claimed = set()
        self.lock = threading.Lock()

    def matches(self, abs_path, max_width, trim):
        return (self.abs_path, self.max_width, self.trim) == (abs_path, max_width, trim)

    def seek(self, page):
        """The reader moved to page: keep working around it, favouring that direction."""
        with self.lock:
            if page != self.cursor:
                self.direction = 1 if page > self.cursor else -1
                self.cursor = page

    def _next_page(self):
        """Claim the unrendered page nearest the reader, on either side."""
        with self.lock:
            n = len(self.pages)
            cursor = min(max(self.cursor, 0), n - 1)
            for p in _prewarm_order(cursor, n, self.direction):
                if p not in self.claimed:
                    self.claimed.add(p)
                    return p
        return None

    def run(self):
        while not self.cancelled:
            if _foreground_renders:
                time.sleep(0.02)
                continue
            p = self._next_page()
            if p is None:
                return
            try:
                _ensure_page(self.abs_path, p, self.pages[p], self.max_width, self.trim,
                             want_data=False, background=True)
            except Exception as e:
                log.warning("Comic prewarm failed for %s page %d: %s", self.abs_path, p, e)


_prewarm_jobs = {}  # user -> _PrewarmJob
_prewarm_lock = threading.Lock()


def _prewarm_args():
    data = request.get_json(silent=True) or {}
    try:
        return (str(data.get("path", "")), int(data.get("page", 0) or 0),
                int(data.get("maxWidth", 0) or 0), bool(data.get("trim")))
    except (TypeError, ValueError):
        return None


@comic_bp.route("/prewarm", methods=["POST"])
def comic_prewarm():
    args = _prewarm_args()
    if args is None:
        return jsonify({"error": "invalid parameters"}), 400
    path, page, max_width, trim = args
    root = current_app.config["MEDIA"]["media"]["root"]
    abs_path = _resolve_path(root, path)
    if not abs_path or not os.path.isfile(abs_path):
        return jsonify({"error": "not found"}), 404
    pages = _get_comic_pages(abs_path)
    if not pages:
        return jsonify({"ok": True})

    user = session.get("user")
    with _prewarm_lock:
        old = _prewarm_jobs.get(user)
        if old and not old.cancelled and old.matches(abs_path, max_width, trim):
            old.seek(page)
            return jsonify({"ok": True})
        if old:
            old.cancelled = True
        job = _PrewarmJob(abs_path, pages, max_width, trim, page)
        _prewarm_jobs[user] = job
    for _ in range(PREWARM_WORKERS):
        threading.Thread(target=job.run, daemon=True).start()
    return jsonify({"ok": True})


@comic_bp.route("/prewarm/cancel", methods=["POST"])
def comic_prewarm_cancel():
    args = _prewarm_args()
    if args is None:
        return jsonify({"error": "invalid parameters"}), 400
    path, _, max_width, trim = args
    root = current_app.config["MEDIA"]["media"]["root"]
    abs_path = _resolve_path(root, path)
    user = session.get("user")
    with _prewarm_lock:
        job = _prewarm_jobs.get(user)
        # Only stop the exact job being closed: a cancel for the previous
        # archive (or previous quality setting) can arrive after the next
        # job has started, and must not kill it.
        if job and job.matches(abs_path, max_width, trim):
            job.cancelled = True
            del _prewarm_jobs[user]
    return jsonify({"ok": True})


@comic_bp.route("/page")
def comic_page():
    config = current_app.config["MEDIA"]
    root = config["media"]["root"]
    path = request.args.get("path", "")
    page = request.args.get("page", 0, type=int)
    max_width = request.args.get("maxWidth", 0, type=int)
    trim = request.args.get("trim", "") == "1"
    if page is None or max_width is None:
        return jsonify({"error": "invalid parameters"}), 400
    abs_path = _resolve_path(root, path)
    if not abs_path or not os.path.isfile(abs_path):
        return jsonify({"error": "not found"}), 404

    pages = _get_comic_pages(abs_path)
    if page < 0 or page >= len(pages):
        return jsonify({"error": "page out of range"}), 400

    cached, mime, data = _ensure_page(abs_path, page, pages[page], max_width, trim,
                                      gone=_client_gone_check())
    if data is _ABANDONED:
        return "", 499  # nobody is listening
    if data is False:
        return jsonify({"error": "failed to read page"}), 500
    if data is None:
        return send_file(cached, mimetype=mime, max_age=PAGE_MAX_AGE)
    return send_file(BytesIO(data), mimetype=mime, max_age=PAGE_MAX_AGE)
