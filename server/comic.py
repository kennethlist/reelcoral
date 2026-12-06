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

from offload import BUSY, in_flight, run_blocking, singleflight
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
        self.background = []  # read-ahead workers, oldest first
        self.foreground = 0   # page requests waiting for or holding a slot
        self.lock = threading.Lock()

    def acquire(self, gone=None, background=False):
        """Wait for a slot. Returns False, without a slot, if gone() turns
        true first. A page request that gets a slot must hand it back with
        release(background=False)."""
        with self.lock:
            if not background:
                self.foreground += 1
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
                        if not background:
                            self.foreground -= 1
                        return False
                # The slot was handed over just as the client left: pass it on.
                self.release(background)
                return False
        return True

    def release(self, background=False):
        with self.lock:
            if not background:
                self.foreground -= 1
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
                 background=False, low_priority=False):
    """Make sure the page is in the on-disk cache, rendering it if needed.

    Returns (cache_file, mimetype, data). data is the page bytes when this call
    (or a concurrent one) produced them, None when the cache file already
    existed, and False when the page could not be read. Concurrent callers for
    the same page share one render.

    gone, if given, reports whether the caller has stopped waiting; a render
    that hasn't started by then is skipped and data is _ABANDONED.

    background marks the read-ahead: it only gets a render slot when no page
    request is waiting for one, and it skips a page that is already being
    rendered (data is then None). low_priority additionally runs any ffmpeg
    decode at a lower CPU priority.
    """
    cached, mime, transcode = _page_target(abs_path, page, page_name, max_width, trim)
    if os.path.exists(cached):
        return cached, mime, None

    def produce():
        if background:
            # The caller below already holds a slot.
            return render()
        if not _render_gate.acquire(gone):
            return _ABANDONED
        try:
            if gone and gone():
                return _ABANDONED
            return render()
        finally:
            _render_gate.release()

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
                raw = jxl_to_jpeg(raw, max_width, quality=quality, nice=low_priority)
            else:
                if is_jxl(page_name):
                    # Decode at full size first; Pillow then trims and resizes.
                    raw = jxl_to_jpeg(raw, 0, quality=95, nice=low_priority)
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
            _render_gate.release(background=True)
        return cached, mime, (None if data is BUSY else data)

    while True:
        data = singleflight(("comic_page", cached), produce)
        # A caller that shared a render someone else abandoned still wants
        # the page: go again.
        if data is not _ABANDONED or (gone and gone()):
            return cached, mime, data


# --- Read-ahead -----------------------------------------------------------------
# Every page the reader opens tells the server where they are; one background
# worker per user then gets pages ready before they are asked for, in two tiers:
#
# 1. The window: the next READ_AHEAD pages in the direction they are reading
#    and READ_BEHIND the other way. Rendered straight away, so the next pages
#    are always ready.
# 2. The rest of the archive, working outward from the reader (two pages ahead
#    for every one behind), at low priority: only while no page request is
#    waiting or rendering and the reader hasn't turned a page in the last
#    REST_QUIET_S, with ffmpeg decodes niced. It stops when the archive is
#    done, when the reader opens another archive (or changes the size/trim
#    settings), or after REST_IDLE_S without a page request.
#
# A move of the reader always takes effect at the next page the worker picks:
# window pages come before the rest. Nothing has to be started or cancelled
# by the client.
#
# A page the client preloads carries the page the reader is actually on in
# POSITION_HEADER, and the window is centred there rather than on the preload.
# That also keeps the window moving while the pages turned to come from the
# browser cache and so never reach the server.

READ_AHEAD = 8
READ_BEHIND = 2
REST_QUIET_S = 0.5
REST_IDLE_S = 600
POSITION_HEADER = "X-Reader-Page"


def _outward(cursor, n, direction):
    """Page indexes working outward from cursor: two in the direction of
    travel for every one the other way, then whatever is left on one side."""
    fwd = back = 1
    while 0 <= cursor + direction * fwd < n or 0 <= cursor - direction * back < n:
        for _ in range(2):
            p = cursor + direction * fwd
            if 0 <= p < n:
                yield p
            fwd += 1
        p = cursor - direction * back
        if 0 <= p < n:
            yield p
        back += 1


class _ReadAhead:
    """One user's read-ahead: where they are and the worker serving it."""

    def __init__(self):
        self.lock = threading.Lock()
        self.target = None  # (abs_path, pages, max_width, trim)
        self.cursor = 0
        self.direction = 1
        self.last_seen = 0.0  # time.monotonic() of the last page request
        self.running = False
        self.done = set()     # page indexes known to be cached (or failed)

    def point(self, abs_path, pages, max_width, trim, page):
        """The reader opened page: centre the window there and make sure the worker runs."""
        with self.lock:
            old = self.target
            if old and (old[0], old[2], old[3]) == (abs_path, max_width, trim):
                if page != self.cursor:
                    self.direction = 1 if page > self.cursor else -1
            else:
                self.direction = 1
                self.done = set()
            self.target = (abs_path, pages, max_width, trim)
            self.cursor = page
            self.last_seen = time.monotonic()
            if self.running:
                return
            self.running = True
        threading.Thread(target=self._run, daemon=True).start()

    def _window(self):
        """Window page indexes, most wanted first."""
        n, c, d = len(self.target[1]), self.cursor, self.direction
        ahead = [c + d * i for i in range(1, READ_AHEAD + 1)]
        behind = [c - d * i for i in range(1, READ_BEHIND + 1)]
        # The page itself first (in case its own request was abandoned), then
        # the next two, the one behind, and the rest.
        order = [c] + ahead[:2] + behind[:1] + ahead[2:] + behind[1:]
        return [p for p in order if 0 <= p < n]

    def _next(self):
        """(job, urgent): the most wanted page that still needs rendering, and
        whether it is in the window. job is None when there is nothing left.
        Called with self.lock held."""
        abs_path, pages, max_width, trim = self.target
        window = self._window()
        in_window = set(window)
        rest = (p for p in _outward(self.cursor, len(pages), self.direction)
                if p not in in_window)
        for urgent, order in ((True, window), (False, rest)):
            for p in order:
                if p in self.done:
                    continue
                cached, _, _ = _page_target(abs_path, p, pages[p], max_width, trim)
                if os.path.exists(cached):
                    self.done.add(p)
                    continue
                if in_flight(("comic_page", cached)):
                    continue  # a page request is rendering it already
                return (abs_path, p, pages[p], max_width, trim), urgent
        return None, False

    def _run(self):
        while True:
            with self.lock:
                # Checked under the lock point() takes, so a move of the
                # reader either is seen here or finds running False and
                # starts a new worker.
                job, urgent = self._next()
                idle = time.monotonic() - self.last_seen
                if job is None or (not urgent and idle > REST_IDLE_S):
                    self.running = False
                    return
            if not urgent and (_render_gate.foreground or idle < REST_QUIET_S):
                time.sleep(0.1)  # stay out of the way, then look again
                continue
            abs_path, p, name, max_width, trim = job
            try:
                _, _, data = _ensure_page(abs_path, p, name, max_width, trim,
                                          want_data=False, background=True,
                                          low_priority=not urgent)
                failed = data is False
            except Exception as e:
                log.warning("Comic read-ahead failed for %s page %d: %s", abs_path, p, e)
                failed = True
            if failed:
                with self.lock:
                    if self.target and self.target[0] == abs_path:
                        self.done.add(p)  # don't retry it in a loop


_read_ahead = {}  # user -> _ReadAhead
_read_ahead_lock = threading.Lock()


def _point_read_ahead(abs_path, pages, max_width, trim, page):
    user = session.get("user")
    with _read_ahead_lock:
        ra = _read_ahead.get(user)
        if ra is None:
            ra = _read_ahead[user] = _ReadAhead()
    ra.point(abs_path, pages, max_width, trim, page)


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

    at = request.headers.get(POSITION_HEADER, type=int)
    if at is None or not 0 <= at < len(pages):
        at = page
    _point_read_ahead(abs_path, pages, max_width, trim, at)

    t0 = time.monotonic()
    cached, mime, data = _ensure_page(abs_path, page, pages[page], max_width, trim,
                                      gone=_client_gone_check())
    ms = round((time.monotonic() - t0) * 1000)
    if data is _ABANDONED:
        return "", 499  # nobody is listening
    if data is False:
        return jsonify({"error": "failed to read page"}), 500
    # How long the server spent on this page, visible per request in the
    # browser's devtools (Network > Timing): "hit" came from the page cache,
    # "render" was decoded/resized for this request (or joined one running).
    kind = "hit" if data is None else "render"
    if ms >= 1000:
        log.info("Slow comic page: %s page %d (%s, jxl=%s) took %d ms",
                 path, page, kind, is_jxl(pages[page]), ms)
    if data is None:
        resp = send_file(cached, mimetype=mime, max_age=PAGE_MAX_AGE)
    else:
        resp = send_file(BytesIO(data), mimetype=mime, max_age=PAGE_MAX_AGE)
    resp.headers["Server-Timing"] = f'page;desc="{kind}";dur={ms}'
    return resp
