import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '../ui';

export interface CommandBlockProps {
  /** Names the block and its copy button for a screen reader. */
  label: string;
  children: string;
  'data-testid'?: string;
}

/** A command to paste in a terminal: shown whole, on as many lines as it needs, and copied in one go. */
export function CommandBlock({ label, children, 'data-testid': testId }: CommandBlockProps) {
  const { t } = useTranslation('ui');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(children);
      setCopied(true);
    } catch {
      // Clipboard access can be refused; the text stays selectable by hand.
    }
  };

  return (
    <div className="rounded-control border border-border bg-surface-sunken">
      <pre data-testid={testId} className="whitespace-pre-wrap break-all p-3 font-mono text-caption text-content">
        {children}
      </pre>
      <div className="flex justify-end border-t border-border-subtle p-2">
        <Button type="button" size="sm" onClick={copy} aria-label={`${t('code.copy')}: ${label}`}>
          {copied ? <Check aria-hidden="true" className="h-4 w-4" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
          {copied ? t('code.copied') : t('code.copy')}
        </Button>
      </div>
    </div>
  );
}
