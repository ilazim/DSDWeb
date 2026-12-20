// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultReceiverId, type HostService } from '@dsdweb/remote';
import { useEffect, useState } from 'react';
import { Head } from './ui';

/** Host side: who holds the control lock, who asked for it, and the owner's release and take-over. */
export function LockSection({ service, receiver = defaultReceiverId }: { service: HostService; receiver?: string }) {
  const [, tick] = useState(0);
  // The lock ages out by itself; redraw once a second while someone holds it.
  useEffect(() => { const timer = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(timer); }, []);
  const control = service.lockOf(receiver);
  const lock = control.snapshot();
  const left = lock.idleLeftMs === undefined ? undefined : Math.ceil(lock.idleLeftMs / 1000);
  return <section aria-label="Control lock">
    <Head title="Control lock" />
    <p className="note" role="status" aria-label="Control lock holder">
      {lock.holder ? <>Held by <strong>{lock.holder.name}</strong>{left === undefined ? '' : `, ${left} s until it lapses`}</> : 'Free. The first control command takes it.'}
    </p>
    {lock.requests.length > 0 && <p className="note">Requested by {lock.requests.map((request) => request.name).join(', ')}.</p>}
    <div className="btns">
      <button type="button" className="btn small" disabled={!lock.holder} onClick={() => service.releaseLock(receiver)}>Release</button>
      <button type="button" className="btn small" onClick={() => control.takeOver(service.hostKey, 'Host')}>Take over</button>
    </div>
  </section>;
}
