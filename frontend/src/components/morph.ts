import { useEffect, useRef, useState } from 'react';

export type Point = [number, number];

/** Re-spaces a line's points to `count` points along the same shape, so lines of different lengths can morph. */
function resample(points: Point[], count: number): Point[] {
  if (!points.length || count < 1) return [];
  if (points.length === count) return points;
  return Array.from({ length: count }, (_, i) => {
    const at = count === 1 ? 0 : (i * (points.length - 1)) / (count - 1);
    const lo = Math.floor(at), hi = Math.min(points.length - 1, lo + 1), f = at - lo;
    return [points[lo][0] + (points[hi][0] - points[lo][0]) * f, points[lo][1] + (points[hi][1] - points[lo][1]) * f];
  });
}

const canAnimate = () => typeof requestAnimationFrame === 'function' && import.meta.env.MODE !== 'test'
  && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

/**
 * The line's points, moving smoothly from its previous shape into the new one whenever the data changes
 * (for example a different month or period picked in a dropdown), instead of being redrawn from scratch.
 */
export function useMorph(target: Point[], ms = 650): Point[] {
  const [shown, setShown] = useState<Point[]>(target);
  const current = useRef<Point[]>(target);
  const key = target.map(point => `${point[0].toFixed(2)},${point[1].toFixed(2)}`).join(' ');
  useEffect(() => {
    const from = resample(current.current, target.length);
    if (!from.length || !canAnimate()) { current.current = target; setShown(target); return; }
    let frame = 0; const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms); const e = 1 - Math.pow(1 - t, 3);
      const next = target.map((point, i) => [from[i][0] + (point[0] - from[i][0]) * e, from[i][1] + (point[1] - from[i][1]) * e] as Point);
      current.current = next; setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ms]);
  return shown.length === target.length ? shown : resample(shown, target.length);
}
