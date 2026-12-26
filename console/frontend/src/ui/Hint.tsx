import { useId, useRef, useState } from 'react';
import * as RadixTooltip from '@radix-ui/react-tooltip';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from './cn';

export interface HintProps {
  /** The words this explains, already on the page: they name the button. */
  about?: string;
  /** The whole name of the button, where "Explanation: ..." does not fit. */
  label?: string;
  /** One or two short sentences. */
  children: React.ReactNode;
  /** The id of the text, for the aria-describedby of the control it explains. */
  id?: string;
  /** The page already holds the text for screen readers. */
  spoken?: boolean;
  className?: string;
}

/**
 * The small "i": what something does or means, for whoever asks. It opens under the mouse, on keyboard focus and at a
 * tap; Escape or a tap elsewhere closes it. One for each group, beside its title. What must not be missed never goes in
 * here: what an action destroys, an error, a warning that is true now, the step somebody has to do next.
 */
export function Hint({ about, label, children, id, spoken = false, className }: HintProps) {
  const { t } = useTranslation('ui');
  const own = useId();
  const textId = id ?? own;
  const [open, setOpen] = useState(false);
  // A tap on the open button counts as one outside the bubble too and closes it before the click arrives.
  const wasOpen = useRef(false);

  return (
    <RadixTooltip.Provider delayDuration={150}>
      <RadixTooltip.Root open={open} onOpenChange={setOpen}>
        <RadixTooltip.Trigger asChild>
          <button
            type="button"
            data-hint=""
            aria-label={label ?? t('hint.label', { about: about ?? '' })}
            aria-describedby={spoken ? undefined : textId}
            onPointerDown={(event) => {
              wasOpen.current = open;
              // Radix closes a tooltip at a press: this one is there to be pressed.
              event.preventDefault();
            }}
            onClick={(event) => {
              event.preventDefault();
              setOpen(event.detail === 0 || !wasOpen.current);
            }}
            className={cn(
              'relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full align-middle text-muted',
              'hover:text-content focus-visible:outline-focus data-[state=delayed-open]:text-content',
              "max-xl:after:absolute max-xl:after:-inset-2.5 max-xl:after:content-['']",
              className
            )}
          >
            <Info aria-hidden="true" className="h-4 w-4" />
          </button>
        </RadixTooltip.Trigger>
        {!spoken && (
          <span id={textId} hidden>
            {children}
          </span>
        )}
        <RadixTooltip.Portal>
          <RadixTooltip.Content
            side="top"
            sideOffset={4}
            collisionPadding={12}
            className={cn(
              'z-popover max-w-[min(22rem,calc(100vw-1.5rem))] rounded-control bg-surface-inverse px-3 py-2',
              'text-pretty text-body font-normal text-content-inverse shadow-popover'
            )}
          >
            {children}
            <RadixTooltip.Arrow className="fill-surface-inverse" />
          </RadixTooltip.Content>
        </RadixTooltip.Portal>
      </RadixTooltip.Root>
    </RadixTooltip.Provider>
  );
}

/** A heading, a legend or a value with its "i" beside it. `about` is needed where the words are not a plain title. */
export function WithHint({
  hint,
  about,
  children
}: {
  hint: React.ReactNode;
  about: string;
  children: React.ReactNode;
}) {
  return (
    <span className="flex items-center gap-1.5">
      {children}
      <Hint about={about}>{hint}</Hint>
    </span>
  );
}

/** For a group of choices: what each of them is for, under one "i". */
export function ChoicesHint({ about, choices }: { about: string; choices: Array<{ title: string; body: string }> }) {
  return (
    <Hint about={about}>
      {choices.map(({ title, body }) => (
        <span key={title} className="block [&+&]:mt-1.5">
          <span className="font-bold">{title}:</span> {body}
        </span>
      ))}
    </Hint>
  );
}
