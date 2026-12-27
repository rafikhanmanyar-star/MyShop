import {useRef, type PointerEvent, type MouseEvent} from 'react';

// Dismiss on the completed gesture, never on pointerdown. The full viewport
// shield must still be present when the browser dispatches its native click.
export function useReportBackdrop(close: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null);
  return {
    onPointerDown(e: PointerEvent) {
      start.current = e.target === e.currentTarget && e.button === 0 && e.isPrimary
        ? { x: e.clientX, y: e.clientY } : null;
    },
    onPointerCancel() { start.current = null; },
    onPointerMove(e: PointerEvent) {
      const a = start.current;
      if (a && Math.hypot(e.clientX - a.x, e.clientY - a.y) > 8) start.current = null;
    },
    onClick(e: MouseEvent) {
      const a = start.current;
      start.current = null;
      if (e.target !== e.currentTarget) return;
      e.stopPropagation();
      e.preventDefault();
      if (a && Math.hypot(e.clientX - a.x, e.clientY - a.y) <= 8) close();
    },
  };
}
