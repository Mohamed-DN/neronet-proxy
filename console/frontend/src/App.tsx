import { BrowserRouter } from 'react-router';

import { AuthProvider } from './context/AuthContext';
import { AppErrorBoundary } from './routes/AppErrorBoundary';
import { LeaveGuard } from './routes/LeaveGuard';
import { AppRouter } from './routes/AppRouter';
import { routes } from './routes/router';

/**
 * The console's root.
 *
 * Order matters here. The global error boundary is outermost, so a failure in
 * any provider still produces a page rather than a blank document. The router is
 * outside the session, so that a new session finds the address where it was left.
 * The query cache belongs to the admitted session and sits inside AuthProvider. Replacing
 * that session also retires route-local state and the previous session's data.
 */
export default function App() {
  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <LeaveGuard>
          <AuthProvider>
            <AppRouter routes={routes} />
          </AuthProvider>
        </LeaveGuard>
      </BrowserRouter>
    </AppErrorBoundary>
  );
}
