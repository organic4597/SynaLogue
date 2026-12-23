import { useEffect, useRef, type RefObject } from "react";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia(REDUCED_MOTION).matches;
}

/**
 * Replays a short opacity/translate entrance when `key` changes.
 * The element stays visible by default; reduced motion and unsupported
 * browsers simply skip the animation.
 */
export function useSoftEnter<T extends HTMLElement>(key: unknown): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const el = ref.current;
    if (!el || prefersReducedMotion() || typeof el.animate !== "function") return;

    const styles = getComputedStyle(el);
    const duration = Number.parseFloat(styles.getPropertyValue("--syna-dur")) || 150;
    const distance = Number.parseFloat(styles.getPropertyValue("--syna-motion-distance")) || 6;
    const easing = styles.getPropertyValue("--syna-ease").trim() || "cubic-bezier(0.22, 1, 0.36, 1)";
    const animation = el.animate(
      [
        { opacity: 0, transform: `translateY(${distance}px)` },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration, easing },
    );
    return () => animation.cancel();
  }, [key]);

  return ref;
}