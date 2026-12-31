import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import api from '../lib/api';

const POLL_INTERVAL_MS = 30_000;

/**
 * AlertPopups: while the app is open, shows each new alert (Alerts page) as a
 * browser notification. The bell lists the same alerts, so nothing is lost
 * when notifications are blocked. Renders nothing.
 */
export default function AlertPopups() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const enabled  = user?.plan === 'pro' || user?.plan === 'admin_lifetime';
  const userId   = user?.id;

  useEffect(() => {
    if (!enabled || !('Notification' in window)) return;
    let since = null; // newest alert already seen; null until the first load
    let live  = true;

    async function check() {
      // Until the owner allows notifications there is nothing to show
      if (Notification.permission !== 'granted') return;
      try {
        const { data } = await api.get('/user/notifications');
        if (!live) return;
        const alerts = (data.notifications ?? []).filter(n => n.insight_type?.startsWith('alert_'));
        const newest = alerts.reduce((t, n) => Math.max(t, Date.parse(n.created_at)), since ?? 0);
        if (since !== null) alerts.filter(n => Date.parse(n.created_at) > since).forEach(show);
        since = newest;
      } catch { /* the next check tries again */ }
    }

    function show(n) {
      try {
        // Same tag = replaces the earlier one, so a busy video never stacks up
        const popup = new Notification('VidaPulse', { body: n.headline, icon: '/favicon.svg', tag: `vp-alert-${n.id}` });
        popup.onclick = () => {
          window.focus();
          navigate(n.video_id ? `/dashboard/videos/${n.video_id}` : '/dashboard');
          popup.close();
        };
      } catch { /* some mobile browsers only allow this from a service worker */ }
    }

    check();
    const timer = setInterval(check, POLL_INTERVAL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [enabled, userId, navigate]);

  return null;
}
