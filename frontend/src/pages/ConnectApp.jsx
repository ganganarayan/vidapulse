import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { apiErrorMessage } from '../lib/api';
import { openConnectRequest, clearConnectRequest } from '../lib/connectRequest';

const EXPIRED = 'This connection request has expired. Start again from your assistant.';

/** /connect-app: the user allows or refuses an AI assistant (backend: mcp/oauth.js). */
export default function ConnectApp() {
  const [req]             = useState(openConnectRequest);
  const [info,  setInfo]  = useState(null);
  const [error, setError] = useState(req ? '' : EXPIRED);
  const [busy,  setBusy]  = useState(false);

  useEffect(() => {
    if (!req) return;
    api.post('/mcp/request', { req })
      .then((r) => setInfo(r.data))
      .catch((err) => setError(err.response?.data?.message || apiErrorMessage(err)));
  }, [req]);

  async function decide(allow) {
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post('/mcp/decide', { req, allow });
      clearConnectRequest();
      window.location.replace(data.redirect_to);
    } catch (err) {
      setError(err.response?.data?.message || apiErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-gray-900 flex flex-col items-center justify-center px-4 py-12">
      <div className="mb-8 flex items-center gap-2">
        <span className="text-amber-500 text-3xl" aria-hidden="true">▶</span>
        <span className="text-2xl font-bold text-amber-500 tracking-tight">VidaPulse</span>
      </div>

      <div className="w-full max-w-md bg-gray-800 border border-gray-700 rounded-2xl p-8 shadow-xl">
        <h1 className="text-xl font-bold text-gray-50 mb-4 break-words">
          {info ? `Connect ${info.client_name} to VidaPulse?` : 'Connect an AI assistant'}
        </h1>

        {error && (
          <div role="alert" className="mb-4 px-4 py-3 bg-red-900/40 border border-red-700/50 rounded-lg text-red-300 text-sm">
            {error}
          </div>
        )}

        {!info && !error && <p className="text-sm text-gray-400">Loading...</p>}

        {info && (
          <>
            <p className="text-sm text-gray-300 mb-3">It will be able to:</p>
            <ul className="text-sm text-gray-300 list-disc pl-5 space-y-1.5 mb-5">
              <li>See your videos and their numbers</li>
              <li>Add, rename and archive videos</li>
              <li>Change player settings and create CTA links</li>
            </ul>
            <dl className="text-sm mb-6 space-y-1.5">
              <div className="flex gap-2">
                <dt className="text-gray-400 flex-shrink-0">Your account:</dt>
                <dd className="text-gray-200 break-all">{info.email}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="text-gray-400 flex-shrink-0">Access goes to:</dt>
                <dd className="text-gray-200 break-all">{info.returns_to}</dd>
              </div>
            </dl>
            <p className="text-xs text-gray-400 mb-5">
              Allow this only if you started it yourself. You can disconnect at any time on the Integrations page.
            </p>
            <div className="flex gap-3">
              <button
                type="button" onClick={() => decide(true)} disabled={busy}
                className="flex-1 px-4 py-2.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-gray-900 text-sm font-semibold rounded-lg transition-colors"
              >
                {busy ? 'Please wait...' : 'Allow'}
              </button>
              <button
                type="button" onClick={() => decide(false)} disabled={busy}
                className="flex-1 px-4 py-2.5 bg-gray-700 hover:bg-gray-600 disabled:opacity-60 text-gray-200 text-sm font-medium rounded-lg transition-colors border border-gray-600"
              >
                Cancel
              </button>
            </div>
          </>
        )}

        {error && !info && (
          <Link to="/dashboard" onClick={clearConnectRequest} className="text-sm text-amber-500 hover:text-amber-400">
            Go to the dashboard
          </Link>
        )}
      </div>
    </main>
  );
}
