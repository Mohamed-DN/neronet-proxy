import { useEffect, useRef } from 'react';

/**
 * Marks a box that scrolls sideways with `data-more="start"`, `"end"` or `"both"` while something lies beyond that edge.
 * index.css fades the edge, so that a cut row does not look like a whole one.
 */
export function useScrollEdges<Element extends HTMLElement>() {
  const ref = useRef<Element>(null);

  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const mark = () => {
      const start = box.scrollLeft > 1;
      const end = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
      if (start || end) box.dataset.more = start && end ? 'both' : start ? 'start' : 'end';
      else delete box.dataset.more;
    };
    mark();
    box.addEventListener('scroll', mark, { passive: true });
    if (typeof ResizeObserver === 'undefined') return () => box.removeEventListener('scroll', mark);
    const observer = new ResizeObserver(mark);
    observer.observe(box);
    for (const child of box.children) observer.observe(child);
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', mark);
    };
  }, []);

  return ref;
}
