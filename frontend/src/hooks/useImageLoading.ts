import { useEffect, useRef, useState } from "react";

// URLs that finished loading in this session. They come straight from the
// browser cache, so there is no reason to hold them back while flipping fast.
const loaded = new Set<string>();
const LOADED_MAX = 4000;

// A flip that follows the previous one within RAPID_MS counts as "cycling":
// the request for a page not known to be cached then waits SETTLE_MS, so
// pages that are skipped past never reach the server at all.
const RAPID_MS = 250;
const SETTLE_MS = 120;
// How long a page may take before the loading indicator appears.
const SLOW_MS = 300;

/**
 * Start loading url. The returned function aborts the request if it is still running.
 *
 * The download goes through fetch() so that it can really be cancelled:
 * clearing the src of a detached Image does not reliably abort its request
 * (notably in Safari), and requests that keep running after the reader has
 * moved on hold on to the browser's handful of connections to the server
 * until the page on screen queues behind them. Once the body has arrived
 * (and so sits in the HTTP cache) an Image decodes it from there, so the
 * <img> that shows the URL next has it ready.
 */
function startLoad(
  url: string,
  onDone: (ok: boolean) => void,
  headers?: Record<string, string>
): () => void {
  const ctrl = new AbortController();
  let img: HTMLImageElement | null = null;
  let finished = false;
  const finish = (ok: boolean) => {
    if (finished) return;
    finished = true;
    if (ok) {
      if (loaded.size >= LOADED_MAX) loaded.clear();
      loaded.add(url);
    }
    onDone(ok);
  };

  fetch(url, { signal: ctrl.signal, credentials: "same-origin", headers })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.arrayBuffer(); // read it all, so it is complete in the cache
      if (ctrl.signal.aborted) return;
      img = new Image();
      img.onload = () => finish(true);
      img.onerror = () => finish(false);
      img.src = url;
    })
    .catch(() => {
      if (!ctrl.signal.aborted) finish(false);
    });

  return () => {
    finished = true;
    ctrl.abort();
    if (img) {
      img.onload = null;
      img.onerror = null;
    }
  };
}

/**
 * Show targetUrl only once it has fully loaded, keeping the previous image up
 * until then. `slow` turns true when the load is taking long enough to
 * deserve a spinner. Changing targetUrl (or unmounting) cancels the load in
 * flight. An empty targetUrl leaves the current image alone.
 */
export function useImageSwap(targetUrl: string): { displayedUrl: string; slow: boolean } {
  const [displayedUrl, setDisplayedUrl] = useState("");
  const [slow, setSlow] = useState(false);
  const displayedRef = useRef("");
  const lastChangeRef = useRef(0);

  useEffect(() => {
    if (!targetUrl || targetUrl === displayedRef.current) {
      setSlow(false);
      return;
    }
    const now = performance.now();
    const rapid = now - lastChangeRef.current < RAPID_MS;
    lastChangeRef.current = now;

    let cancelLoad: (() => void) | null = null;
    const begin = () => {
      cancelLoad = startLoad(targetUrl, (ok) => {
        // On failure keep a working image rather than swapping in a broken one.
        if (ok || !displayedRef.current) {
          displayedRef.current = targetUrl;
          setDisplayedUrl(targetUrl);
        }
        clearTimeout(slowTimer);
        setSlow(false);
      });
    };
    const slowTimer = setTimeout(() => setSlow(true), SLOW_MS);
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    if (rapid && !loaded.has(targetUrl)) settleTimer = setTimeout(begin, SETTLE_MS);
    else begin();

    return () => {
      clearTimeout(slowTimer);
      if (settleTimer) clearTimeout(settleTimer);
      cancelLoad?.();
    };
  }, [targetUrl]);

  return { displayedUrl, slow: slow && !!targetUrl && targetUrl !== displayedUrl };
}

/**
 * Preload urls in the given order, a few at a time. When the list changes,
 * requests for URLs no longer in it are aborted; unmounting aborts them all.
 * While `paused`, no new requests start (ones already running carry on), so
 * the image the user is waiting for isn't competing with its neighbours.
 * `headers` go with each request (the value current when it starts); they
 * don't change what is cached, only what the server learns from the request.
 */
export function useImagePreload(
  urls: string[],
  concurrency = 2,
  paused = false,
  headers?: Record<string, string>
) {
  const stateRef = useRef({
    wanted: [] as string[],
    inflight: new Map<string, () => void>(),
    failed: new Set<string>(),
    paused: false,
    headers: undefined as Record<string, string> | undefined,
  });
  stateRef.current.headers = headers;

  const key = urls.join("\n");
  useEffect(() => {
    const st = stateRef.current;
    st.wanted = urls;
    for (const [url, cancel] of st.inflight) {
      if (!urls.includes(url)) {
        cancel();
        st.inflight.delete(url);
      }
    }
    st.paused = paused;
    const pump = () => {
      if (st.paused) return;
      for (const url of st.wanted) {
        if (st.inflight.size >= concurrency) return;
        if (loaded.has(url) || st.failed.has(url) || st.inflight.has(url)) continue;
        st.inflight.set(
          url,
          startLoad(
            url,
            (ok) => {
              st.inflight.delete(url);
              if (!ok) st.failed.add(url);
              pump();
            },
            st.headers
          )
        );
      }
    };
    pump();
  }, [key, concurrency, paused]);

  useEffect(() => {
    const st = stateRef.current;
    return () => {
      st.wanted = [];
      for (const cancel of st.inflight.values()) cancel();
      st.inflight.clear();
    };
  }, []);
}
