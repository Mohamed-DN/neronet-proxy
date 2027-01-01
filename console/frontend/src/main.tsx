import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import { installStaleBundleReload } from './routes/staleBundle';
import { initI18n } from './i18n';
import { ThemeProvider } from './theme/ThemeProvider';
import { ToastProvider } from './ui/Toast';
import { AccessChangeDialog } from './components/AccessChangeDialog';
import { TooltipProvider } from './ui/Tooltip';
import './index.css';

installStaleBundleReload();
initI18n();

const container = document.getElementById('root');
if (!container) {
  throw new Error('The document has no #root element to mount the console into');
}
const root = ReactDOM.createRoot(container);

function mount(children: React.ReactNode) {
  root.render(
    <React.StrictMode>
      <ThemeProvider>
        <TooltipProvider>
          <ToastProvider>
            {children}
            <AccessChangeDialog />
          </ToastProvider>
        </TooltipProvider>
      </ThemeProvider>
    </React.StrictMode>
  );
}

/*
 * The primitive gallery is a development tool, not a page of the product. The
 * condition is statically false in a production build, so the import below is
 * removed with it and the gallery never reaches a bundle an operator loads.
 */
if (import.meta.env.DEV && window.location.pathname === '/__design') {
  const { DesignGallery } = await import('./design/DesignGallery.jsx');
  mount(<DesignGallery />);
} else {
  mount(<App />);
}

// The offline page (public/sw.js). It is a help and not a need, so a browser that refuses it is left alone.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
