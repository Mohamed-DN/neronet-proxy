import { useEffect, useState } from 'react';
import { Link } from 'react-router';

import { cn } from '../../../ui';

interface Section {
  id: string;
  title: string;
}

const headingsIn = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('[data-card] h2')].filter(
    (heading) => !heading.closest('[data-state="inactive"]')
  );
const cardOf = (heading: HTMLElement | undefined) => heading?.closest('[data-card]')?.id ?? null;

/**
 * The sections of a long page as stops on a vertical line, beside the page. It
 * reads them from the cards inside `root` that have a heading, because which are
 * there depends on the role and on what the server answers. The group that is not
 * in sight stays in the document and is left out.
 */
export function SectionLine({ root, label }: { root: React.RefObject<HTMLElement>; label: string }) {
  const [sections, setSections] = useState<Section[]>([]);
  const [here, setHere] = useState<string | null>(null);

  useEffect(() => {
    const container = root.current;
    if (!container) return;
    const read = () => {
      const next = headingsIn(container).map((heading) => ({
        id: cardOf(heading) ?? '',
        title: heading.textContent ?? ''
      }));
      setSections((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    // The section you are in is the last one whose heading has passed the upper third of the window.
    const locate = () => {
      const all = headingsIn(container);
      const passed = all.filter((heading) => heading.getBoundingClientRect().top < window.innerHeight / 3);
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      setHere(cardOf(atEnd && window.scrollY > 0 ? all.at(-1) : (passed.at(-1) ?? all[0])));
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
              <Link
                to={`#${section.id}`}
                aria-current={current ? 'location' : undefined}
                className={cn(
                  'block rounded-control text-body text-ink hover:underline focus-visible:outline-focus',
                  current ? 'font-bold' : 'font-medium'
                )}
              >
                {section.title}
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
