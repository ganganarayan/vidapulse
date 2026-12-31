import React, { useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { initPixel, pixelPageView } from './lib/pixel';

import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ToastProvider }         from './contexts/ToastContext';
import { ThemeProvider }         from './contexts/ThemeContext';
import { UpgradeProvider, useUpgrade } from './contexts/UpgradeContext';
import ImpersonationBanner       from './components/ImpersonationBanner';
import UpgradeModal              from './components/UpgradeModal';
import AccountLifecycleNotices   from './components/AccountLifecycleNotices';
import { useVersionWatcher }     from './hooks/useVersionWatcher';
import Login             from './pages/Login';
import Register          from './pages/Register';
import SetPassword       from './pages/SetPassword';
import ForgotPassword    from './pages/ForgotPassword';
import ResetPassword     from './pages/ResetPassword';
import Dashboard         from './pages/Dashboard';
import VideoDetail       from './pages/VideoDetail';
import WebhookSettings   from './pages/WebhookSettings';
import OnboardingHealth  from './pages/OnboardingHealth';
import OnboardingState   from './pages/OnboardingState';
import EventWebhooks     from './pages/EventWebhooks';
import AdminUsers        from './pages/AdminUsers';
import AccountSettings   from './pages/AccountSettings';
import ScriptGenerator   from './pages/ScriptGenerator';
import OverviewPage      from './pages/OverviewPage';
import IntegrationsPage  from './pages/IntegrationsPage';
import HelpPage          from './pages/HelpPage';
import AdminHelpPage     from './pages/AdminHelpPage';
import EventsPage        from './pages/EventsPage';
import FunnelsPage       from './pages/FunnelsPage';
import AlertsPage        from './pages/AlertsPage';
import AlertPopups       from './components/AlertPopups';
import ReportsPage       from './pages/ReportsPage';
import CTATrackingPage   from './pages/CTATrackingPage';
import TrackingLogs      from './pages/TrackingLogs';
import AdminWebhookLog   from './pages/AdminWebhookLog';
import AdminTrackingLogs from './pages/AdminTrackingLogs';
import AdminPromotionPage from './pages/AdminPromotionPage';
import AdminRevenue       from './pages/AdminRevenue';
import AdminCopyData     from './pages/AdminCopyData';
import AdminWake         from './pages/AdminWake';
import AdminPageViews    from './pages/AdminPageViews';
import UpgradePage       from './pages/UpgradePage';
import PaymentSuccess    from './pages/PaymentSuccess';
import BillingPage       from './pages/BillingPage';
import AudiencePage     from './pages/AudiencePage';
import ConnectApp       from './pages/ConnectApp';
import { captureConnectRequest, connectRequestWaiting } from './lib/connectRequest';

/**
 * ProtectedRoute
 *
 * Waits for AuthProvider to finish loading, then either:
 *   - Renders children (authenticated user)
 *   - Redirects to /login (no valid session)
 */
function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <span className="text-amber-500 text-3xl select-none">{'▶︎'}</span>
          <div className="w-5 h-5 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    );
  }

  if (!user) return <Navigate to="/login" replace />;
  return children;
}

/**
 * AdminRoute
 *
 * Extends ProtectedRoute: additionally requires role='admin' or
 * plan='admin_lifetime'. Non-admins are redirected to /dashboard.
 */
function AdminRoute({ children }) {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <span className="text-amber-500 text-3xl select-none">{'▶︎'}</span>
          <div className="w-5 h-5 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    );
  }

  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'admin' && user.plan !== 'admin_lifetime') {
    return <Navigate to="/dashboard" replace />;
  }
  return children;
}

// Mounted inside the provider tree so the api helper works normally.
// Polls /api/version every 60 s and reloads when a new deploy is detected.
function VersionWatcher() {
  useVersionWatcher();
  return null;
}

/**
 * PixelTracker — fires a Meta Pixel PageView on every route change.
 * Must be rendered inside <BrowserRouter> so useLocation() works.
 */
function PixelTracker() {
  const location = useLocation();
  useEffect(() => {
    pixelPageView();
  }, [location.pathname]);
  return null;
}

// Keep an assistant's connection request before any redirect to /login, and
// before the pixel below reports the page address.
captureConnectRequest();

// Initialise Meta Pixel once when the module is first loaded.
// No-op when VITE_META_PIXEL_ID is blank.
initPixel();

// ─────────────────────────────────────────────────────────────────────────
// Email upgrade-intent capture
//
// Marketing emails link to /dashboard?upgrade=starter (or ?upgrade=pro).
// We stash the intent in localStorage at first page load — BEFORE the
// login redirect strips the query string — so it survives the round trip
// through /login. After the user is authenticated, UpgradeIntentHandler
// reads it and opens the upgrade modal pre-focused on the chosen plan.
// ─────────────────────────────────────────────────────────────────────────
const PENDING_UPGRADE_KEY = 'vp_pending_upgrade';
(function captureUpgradeIntent() {
  try {
    const plan = new URLSearchParams(window.location.search).get('upgrade');
    if (plan === 'starter' || plan === 'pro') {
      localStorage.setItem(PENDING_UPGRADE_KEY, plan);
    }
  } catch { /* localStorage blocked — ignore */ }
})();

/**
 * Opens the upgrade modal once after login when an email upgrade-intent
 * is pending. Fires only for authenticated users, then clears the flag so
 * it never re-opens on subsequent navigations or refreshes.
 */
function UpgradeIntentHandler() {
  const { user } = useAuth();
  const { showUpgrade } = useUpgrade();
  useEffect(() => {
    if (!user) return;
    let plan = null;
    try { plan = localStorage.getItem(PENDING_UPGRADE_KEY); } catch { /* ignore */ }
    if (plan === 'starter' || plan === 'pro') {
      try { localStorage.removeItem(PENDING_UPGRADE_KEY); } catch { /* ignore */ }
      showUpgrade(plan);
    }
  }, [user, showUpgrade]);
  return null;
}

/**
 * After signing in (any method), go back to the connection request that brought
 * the user here. See lib/connectRequest.js.
 */
function ConnectRequestHandler() {
  const { user } = useAuth();
  useEffect(() => {
    if (user && window.location.pathname !== '/connect-app' && connectRequestWaiting()) {
      window.location.replace('/connect-app');
    }
  }, [user]);
  return null;
}

export default function App() {
  return (
    <ThemeProvider>
    <AuthProvider>
      <ToastProvider>
      <UpgradeProvider>
      <BrowserRouter>
        {/*
          ImpersonationBanner + UpgradeModal sit outside <Routes> so they
          persist across all route transitions.
          UpgradeModal renders nothing when upgradeTarget is null.
        */}
        <VersionWatcher />
        <PixelTracker />
        <UpgradeIntentHandler />
        <ConnectRequestHandler />
        <AlertPopups />
        <ImpersonationBanner />
        <UpgradeModal />
        <AccountLifecycleNotices />
        <Routes>

          {/* ── Auth pages (public) ─────────────────────────── */}
          <Route path="/login"           element={<Login />} />
          <Route path="/register"        element={<Register />} />
          <Route path="/set-password"    element={<SetPassword />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password"  element={<ResetPassword />} />

          {/* ── Overview (protected) — aggregate stats home ─── */}
          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <OverviewPage />
              </ProtectedRoute>
            }
          />

          {/* ── Videos list (protected) ────────────────────── */}
          <Route
            path="/videos"
            element={
              <ProtectedRoute>
                <Dashboard />
              </ProtectedRoute>
            }
          />

          {/* ── Video detail (protected) ───────────────────── */}
          <Route
            path="/dashboard/videos/:id"
            element={
              <ProtectedRoute>
                <VideoDetail />
              </ProtectedRoute>
            }
          />

          {/* ── Account settings (protected) ──────────────────── */}
          <Route
            path="/account"
            element={
              <ProtectedRoute>
                <AccountSettings />
              </ProtectedRoute>
            }
          />

          {/* ── Audience (all authenticated users) ────────────────── */}
          <Route
            path="/audience"
            element={
              <ProtectedRoute>
                <AudiencePage />
              </ProtectedRoute>
            }
          />

          {/* ── Analytics pages (all authenticated users) ───────── */}
          <Route path="/events"       element={<ProtectedRoute><EventsPage /></ProtectedRoute>} />
          <Route path="/funnels"      element={<ProtectedRoute><FunnelsPage /></ProtectedRoute>} />
          <Route path="/cta-tracking"  element={<ProtectedRoute><CTATrackingPage /></ProtectedRoute>} />
          <Route path="/tracking-logs" element={<ProtectedRoute><TrackingLogs /></ProtectedRoute>} />
          <Route path="/alerts"       element={<ProtectedRoute><AlertsPage /></ProtectedRoute>} />
          <Route path="/reports"      element={<ProtectedRoute><ReportsPage /></ProtectedRoute>} />

          {/* ── Upgrade / pricing (all authenticated users) ──────── */}
          <Route
            path="/upgrade"
            element={
              <ProtectedRoute>
                <UpgradePage />
              </ProtectedRoute>
            }
          />

          {/* ── Payment success / activation polling ─────────────── */}
          <Route
            path="/payment/:plan"
            element={
              <ProtectedRoute>
                <PaymentSuccess />
              </ProtectedRoute>
            }
          />

          {/* ── Billing history ───────────────────────────────────── */}
          <Route
            path="/billing"
            element={
              <ProtectedRoute>
                <BillingPage />
              </ProtectedRoute>
            }
          />

          {/* ── Integrations (all authenticated users) ───────────── */}
          <Route
            path="/integrations"
            element={
              <ProtectedRoute>
                <IntegrationsPage />
              </ProtectedRoute>
            }
          />

          {/* ── Allow an AI assistant to connect (MCP sign-in) ───── */}
          <Route
            path="/connect-app"
            element={
              <ProtectedRoute>
                <ConnectApp />
              </ProtectedRoute>
            }
          />

          {/* ── Help & Support (all authenticated users) ─────────── */}
          <Route
            path="/help"
            element={
              <ProtectedRoute>
                <HelpPage />
              </ProtectedRoute>
            }
          />

          {/* ── Admin pages (admin role or admin_lifetime plan) ──── */}
          <Route
            path="/admin/users"
            element={
              <AdminRoute>
                <AdminUsers />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/webhook"
            element={
              <AdminRoute>
                <WebhookSettings />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/help"
            element={
              <AdminRoute>
                <AdminHelpPage />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/onboarding"
            element={
              <AdminRoute>
                <OnboardingHealth />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/onboarding-state"
            element={
              <AdminRoute>
                <OnboardingState />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/event-webhooks"
            element={
              <AdminRoute>
                <EventWebhooks />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/copy-data"
            element={
              <AdminRoute>
                <AdminCopyData />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/wake"
            element={
              <AdminRoute>
                <AdminWake />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/page-views"
            element={
              <AdminRoute>
                <AdminPageViews />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/webhook-log"
            element={
              <AdminRoute>
                <AdminWebhookLog />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/tracking-logs"
            element={
              <AdminRoute>
                <AdminTrackingLogs />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/promotion"
            element={
              <AdminRoute>
                <AdminPromotionPage />
              </AdminRoute>
            }
          />
          <Route
            path="/admin/revenue"
            element={
              <AdminRoute>
                <AdminRevenue />
              </AdminRoute>
            }
          />

          {/* ── Script Generator (standalone, no auth required) ── */}
          <Route path="/scripts" element={<ScriptGenerator />} />

          {/* ── Default redirects ──────────────────────────── */}
          <Route path="/"  element={<Navigate to="/dashboard" replace />} />
          <Route path="*"  element={<Navigate to="/dashboard" replace />} />

        </Routes>
      </BrowserRouter>
      </UpgradeProvider>
      </ToastProvider>
    </AuthProvider>
    </ThemeProvider>
  );
}
