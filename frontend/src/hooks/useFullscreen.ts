import { useEffect, useState } from "react";

// All pages fullscreen the whole document (not their own container) so the
// state survives SPA navigation: listing -> gallery -> player -> reader -> back.
// Fullscreening a page's container would drop out as soon as that element
// unmounts (route change, loading state), and each page would disagree about
// whether we're currently fullscreen.
export function useFullscreen() {
  // iOS Safari has no Fullscreen API; callers hide the toggle where it can't work
  const supported = typeof document !== "undefined" && !!document.fullscreenEnabled;
  const [isFullscreen, setIsFullscreen] = useState(
    () => typeof document !== "undefined" && !!document.fullscreenElement
  );

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    onFs();
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  function toggle() {
    if (!supported) return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  return { supported, isFullscreen, toggle };
}
