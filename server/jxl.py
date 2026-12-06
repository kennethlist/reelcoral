"""JPEG XL support: decode to a Pillow image.

Pillow has no JPEG XL codec and browser support for the format is still
uneven, so every JXL that reaches a browser is decoded server-side and
re-encoded as JPEG. This module does the decode, via raw pixels (PNM), and
hands back a Pillow image, which is then trimmed, resized and encoded like
any other page.

The decode uses libjxl's own djxl (package libjxl-tools), which is about
twice as fast as ffmpeg's decoder; ffmpeg (built with libjxl) is the fallback
when djxl is missing or fails on a file. Decoding straight to raw pixels also
avoids encoding an intermediate JPEG only to decode it again.
"""
import logging
import os
import shutil
import subprocess
import tempfile
from io import BytesIO

from PIL import Image

from offload import run_blocking

log = logging.getLogger(__name__)

JXL_EXTS = {".jxl"}

_DJXL = shutil.which("djxl")
if not _DJXL:
    log.warning("djxl not found (install libjxl-tools); decoding JPEG XL with ffmpeg, which is slower")


def is_jxl(name):
    return name.lower().endswith(".jxl")


def _run(cmd, nice, timeout, **kwargs):
    if nice:
        cmd = ["nice", "-n", "10"] + cmd
    return subprocess.run(cmd, capture_output=True, timeout=timeout, **kwargs)


def _djxl_to_pnm(data, nice, timeout):
    # djxl reads and writes files only. The temp dir is a tmpfs in the
    # container (docker-compose), so this stays in memory.
    fd, src = tempfile.mkstemp(suffix=".jxl")
    dst = src[:-4] + ".ppm"
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        # 8 bits per sample: high-bit-depth sources would otherwise come out
        # as 16-bit PNM, which buys nothing for a JPEG at the end.
        result = _run([_DJXL, src, dst, "--quiet", "--bits_per_sample=8"], nice, timeout)
        if result.returncode != 0:
            raise RuntimeError(f"djxl rc={result.returncode}: "
                               + result.stderr.decode(errors="replace").strip()[:300])
        with open(dst, "rb") as f:
            out = f.read()
        if not out:
            raise RuntimeError("djxl produced no output")
        return out
    finally:
        for p in (src, dst):
            try:
                os.unlink(p)
            except OSError:
                pass


def _ffmpeg_to_pnm(data, nice, timeout):
    # -xerror: on a corrupt file ffmpeg otherwise retries forever, logging
    # the same error until the timeout, with stderr piling up in memory here.
    result = _run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-xerror",
                   "-f", "jpegxl_pipe", "-i", "pipe:0", "-frames:v", "1",
                   "-pix_fmt", "rgb24", "-c:v", "ppm", "-f", "image2pipe", "pipe:1"],
                  nice, timeout, input=data)
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError(f"ffmpeg rc={result.returncode}: "
                           + result.stderr.decode(errors="replace").strip()[:300])
    return result.stdout


_PAM_MODES = {1: "L", 2: "LA", 3: "RGB", 4: "RGBA"}


def _open_pnm(data):
    """Open PNM bytes as a Pillow image. Pillow reads PPM/PGM itself, but
    not PAM ("P7"), which djxl writes for images with alpha."""
    if not data.startswith(b"P7"):
        img = Image.open(BytesIO(data))
        img.load()
        return img
    end = data.index(b"ENDHDR\n")
    fields = {}
    for line in data[3:end].decode("ascii").splitlines():
        key, _, value = line.partition(" ")
        fields[key] = value.strip()
    width, height = int(fields["WIDTH"]), int(fields["HEIGHT"])
    mode = _PAM_MODES.get(int(fields["DEPTH"]))
    if mode is None or int(fields["MAXVAL"]) != 255:
        raise ValueError(f"unsupported PAM: {fields}")
    return Image.frombytes(mode, (width, height), data[end + 7:])


def jxl_decode(data, nice=False, timeout=30):
    """Decode JXL bytes to a Pillow image, or None if it can't be decoded.
    nice runs the decoder at a lower CPU priority, for background work.

    Safe to call from a request greenlet: the subprocess is cooperative under
    gevent, and reading its output into an image runs on the threadpool.
    """
    if _DJXL:
        try:
            return run_blocking(_open_pnm, _djxl_to_pnm(data, nice, timeout))
        except Exception as e:
            log.warning("djxl decode failed, trying ffmpeg: %s", e)
    try:
        return run_blocking(_open_pnm, _ffmpeg_to_pnm(data, nice, timeout))
    except Exception as e:
        log.warning("JXL decode failed: %s", e)
        return None
