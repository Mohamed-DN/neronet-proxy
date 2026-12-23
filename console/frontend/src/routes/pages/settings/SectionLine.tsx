import { useEffect, useState } from 'react';

import { cn } from '../../../ui';

interface Section {
  id: string;
  title: string;
}

/**
 * The sections of a long page as stops on a vertical line, beside the page. It
 * reads them from the h2 headings inside `root`, because which cards are there
 * depends on the role and on what the server answers.
 */
export function SectionLine({ root, label }: { root: React.RefObject<HTMLElement>; label: string }) {
  const [sections, setSections] = useState<Section[]>([]);
  const [here, setHere] = useState<string | null>(null);

  useEffect(() => {
    const container = root.current;
    if (!container) return;
    const read = () => {
      const next = [...container.querySelectorAll<HTMLElement>('h2')].map((heading, index) => {
        if (!heading.id) heading.id = `section-${index}-${Math.random().toString(36).slice(2, 7)}`;
        heading.style.scrollMarginTop = 'calc(var(--top-bar-height, 3.5rem) + 2rem)';
        return { id: heading.id, title: heading.textContent ?? '' };
      });
      setSections((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    // The section you are in is the last one whose heading has passed the upper third of the window.
    const locate = () => {
      const passed = [...container.querySelectorAll<HTMLElement>('h2')].filter(
        (heading) => heading.getBoundingClientRect().top < window.innerHeight / 3
      );
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const all = container.querySelectorAll<HTMLElement>('h2');
      setHere((atEnd && window.scrollY > 0 ? all[all.length - 1] : (passed.at(-1) ?? all[0]))?.id ?? null);
    };
    const update = () => {
      read();
      locate();
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    window.addEventListener('scroll', locate, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', locate);
    };
  }, [root]);

  if (sections.length < 2) return null;

  return (
    <nav aria-label={label} className="sticky top-[calc(var(--top-bar-height,3.5rem)+2rem)] self-start">
      <ol>
        {sections.map((section, index) => {
          const current = section.id === here;
          return (
            <li key={section.id} className="relative pb-5 pl-8 last:pb-0">
              {index < sections.length - 1 && (
                <span aria-hidden="true" className="absolute bottom-[-6px] left-[6px] top-2 w-1 bg-ink" />
              )}
              <span
                aria-hidden="true"
                className={cn(
                  'absolute left-0 top-[3px] h-4 w-4 rounded-pill border-[3.5px] border-ink',
                  current ? 'bg-signal' : 'bg-sheet'
                )}
              />
              <a
                href={`#${section.id}`}
                aria-current={current ? 'location' : undefined}
                className={cn(
                  'block rounded-control text-body text-ink hover:underline focus-visible:outline-focus',
                  current ? 'font-bold' : 'font-medium'
                )}
              >
                {section.title}
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
