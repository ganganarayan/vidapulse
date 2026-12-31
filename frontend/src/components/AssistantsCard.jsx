import React, { useEffect, useState } from 'react';
import api, { apiErrorMessage } from '../lib/api';
import { formatIST } from '../lib/date';
import { useToast } from '../contexts/ToastContext';

/** Integrations page: connect Claude or another AI assistant over MCP, and disconnect it. */
export default function AssistantsCard() {
  const { showToast } = useToast();
  const [data,  setData]  = useState(null);
  const [error, setError] = useState('');
  const [busy,  setBusy]  = useState(null);

  useEffect(() => {
    api.get('/mcp/connections')
      .then((r) => setData(r.data))
      .catch((err) => setError(apiErrorMessage(err, 'Could not load your assistants.')));
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(data.url);
      showToast('Address copied');
    } catch {
      showToast('Could not copy. Select the address and copy it.', 'error');
    }
  }

  async function disconnect(id) {
    setBusy(id);
    try {
      await api.delete(`/mcp/connections/${id}`);
      setData((d) => ({ ...d, connections: d.connections.filter((c) => c.id !== id) }));
      showToast('Disconnected');
    } catch (err) {
      showToast(apiErrorMessage(err, 'Could not disconnect.'), 'error');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="bg-gray-800/40 border border-gray-700/50 rounded-xl overflow-hidden mb-6">
      <div className="px-6 py-5 border-b border-gray-700/40">
        <h2 className="text-base font-semibold text-gray-100">AI assistants</h2>
        <p className="text-xs text-gray-400">
          Ask Claude, or another assistant that supports MCP, about your videos in plain words.
        </p>
      </div>

      <div className="px-6 py-5">
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
        {!data && !error && <p className="text-sm text-gray-400">Loading...</p>}

        {data && (
          <>
            <label htmlFor="mcp-url" className="block text-xs font-semibold text-gray-300 mb-1.5">Connector address</label>
            <div className="flex gap-2">
              <input
                id="mcp-url" type="text" readOnly value={data.url} onFocus={(e) => e.target.select()}
                className="flex-1 min-w-0 bg-gray-900/60 border border-gray-700 rounded-lg px-3 py-2.5 text-sm text-gray-200 focus-brand"
              />
              <button
                type="button" onClick={copy}
                className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-gray-900 text-sm font-semibold rounded-lg transition-colors"
              >
                Copy
              </button>
            </div>
            <p className="text-xs text-gray-400 mt-2">
              In Claude: Settings, Connectors, Add custom connector, paste this address, then sign in here and press Allow.
            </p>

            {data.connections.length > 0 && (
              <ul className="mt-5 divide-y divide-gray-700/40 border-t border-gray-700/40">
                {data.connections.map((c) => (
                  <li key={c.id} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-gray-200 break-words">{c.client_name}</p>
                      <p className="text-xs text-gray-400">
                        Connected {formatIST(c.created_at)}
                        {c.last_used_at ? `, last used ${formatIST(c.last_used_at)}` : ', not used yet'}
                      </p>
                    </div>
                    <button
                      type="button" onClick={() => disconnect(c.id)} disabled={busy === c.id}
                      className="px-3 py-1.5 bg-gray-700 hover:bg-gray-600 disabled:opacity-60 text-gray-200 text-xs font-medium rounded-lg border border-gray-600 transition-colors"
                    >
                      {busy === c.id ? 'Disconnecting...' : 'Disconnect'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
