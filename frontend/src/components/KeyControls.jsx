import React, { useState } from 'react';
import { copyText } from './SecretInput';
import { apiErrorMessage } from '../lib/api';

/**
 * KeyControls: the buttons beside a SAVED key.
 *
 *   Disable or Enable, and Delete   always
 *   View and Copy                   only with `fetchValue`, for keys the page does not
 *                                   hold. Elsewhere SecretInput's eye and copy do this.
 *
 * onStep('disable' | 'enable' | 'delete') and fetchValue('view' | 'copy') return promises.
 */
export default function KeyControls({ label, off, onStep, fetchValue }) {
  const [shown,  setShown]  = useState('');
  const [copied, setCopied] = useState(false);
  const [busy,   setBusy]   = useState(false);
  const [error,  setError]  = useState('');

  async function run(work) {
    setBusy(true); setError('');
    try { await work(); }
    catch (err) { setError(err?.response ? apiErrorMessage(err, 'That did not work.') : (err?.message || 'That did not work.')); }
    finally { setBusy(false); }
  }

  function step(name) {
    if (name === 'disable' && !window.confirm(`Disable ${label}? The app stops using it until you enable it again.`)) return;
    if (name === 'delete'  && !window.confirm(`Delete ${label}? The app stops using it, and it cannot be brought back.`)) return;
    run(async () => { await onStep(name); if (name === 'delete') setShown(''); });
  }

  const copy = () => run(async () => {
    if (!(await copyText(await fetchValue('copy')))) throw new Error('The browser would not copy. Press View and copy it by hand.');
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  });

  const btn = 'px-3 py-1.5 rounded-md text-xs font-semibold border transition disabled:opacity-30 disabled:cursor-not-allowed';
  const plain = `${btn} border-gray-600 text-gray-300 hover:bg-gray-700`;

  return (
    <div className="mt-2">
      <div className="flex items-center gap-2 flex-wrap">
        {fetchValue && (
          <>
            <button type="button" className={plain} disabled={busy}
              onClick={() => (shown ? setShown('') : run(async () => setShown(await fetchValue('view'))))}>
              {shown ? 'Hide' : 'View'}
            </button>
            <button type="button" className={plain} disabled={busy} onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
          </>
        )}
        <button type="button" className={plain} disabled={busy} onClick={() => step(off ? 'enable' : 'disable')}>
          {off ? 'Enable' : 'Disable'}
        </button>
        <button type="button" className={`${btn} border-red-500/40 text-red-300 hover:bg-red-500/10`} disabled={busy} onClick={() => step('delete')}>
          Delete
        </button>
        {off && <span className="text-xs text-gray-300">🟡 Disabled</span>}
      </div>
      {shown && <code className="block mt-2 text-xs text-gray-200 break-all">{shown}</code>}
      {error && <p className="text-xs text-red-400 mt-1">{error}</p>}
    </div>
  );
}
