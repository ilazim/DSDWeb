// SPDX-License-Identifier: GPL-3.0-or-later
import { algorithmText, keyIdText } from './encryption';

const greenHelp = 'A key is applied to this call and its audio is playing. This does not confirm the audio is intelligible: a wrong key sounds like noise.';
const redHelp = 'This call is encrypted and its audio is not playing for you. Either no key is applied to it, or the host mutes encrypted audio, or your role, talkgroup limits, mutes or bandwidth mode do not deliver it.';

const Icon = ({ open }: { open: boolean }) => <svg className="enc-icon" viewBox="0 0 16 16" width="1em" height="1em" aria-hidden="true" focusable="false"
  fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
  <rect x="3" y="7" width="10" height="7" rx="1" />
  <path d={open ? 'M5.5 7V5a2.5 2.5 0 0 1 4.9-.7' : 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2'} />
</svg>;

/**
 * The per-call encryption flag: text, icon and colour together. Green says a key is applied to the call; it never says the
 * audio is correct, so it is worded "Decrypted" and explained in the tooltip and the help text.
 */
export function EncryptionFlag({ decrypted, count }: { decrypted: boolean; count?: number }) {
  const label = decrypted ? (count && count > 1 ? `Decrypted · ${count}` : 'Decrypted') : 'Encrypted · not decrypted';
  return <span className="tag enc-flag" data-decrypted={decrypted} title={decrypted ? greenHelp : redHelp}>
    <Icon open={decrypted} /><span>{label}</span><span className="sr-only">. {decrypted ? greenHelp : redHelp}</span>
  </span>;
}

/** Algorithm and key id for holders of Encryption metadata, as secondary detail. Nothing is shown for a value the host withheld. */
export function EncryptionDetail({ call }: { call: Record<string, any> }) {
  const parts = [algorithmText(call.enc_alg) && `Algorithm ${algorithmText(call.enc_alg)}`, keyIdText(call.enc_kid) && `Key ID ${keyIdText(call.enc_kid)}`].filter(Boolean);
  return parts.length ? <small className="enc-detail muted">{parts.join(' · ')}</small> : null;
}

/**
 * The quiet line for roles that cannot see the encrypted call itself. It does not say anything can be heard. The space is
 * reserved while `reserve` is set, so it appearing and going never moves what is below. The status region announces only a
 * change between nothing and something, not each change of count.
 */
export function EncryptionStatus({ hidden, decrypted = 0, reserve }: { hidden: number; decrypted?: number; reserve: boolean }) {
  if (!reserve && hidden === 0) return null;
  const text = hidden === 1 ? 'Encrypted call in progress' : `${hidden} encrypted calls in progress`;
  // The anonymous green: a key is applied to that many of the calls and this client's role hears them. Nothing says which calls.
  const green = Math.min(decrypted, hidden);
  return <p className="note enc-status" data-active={hidden > 0} title={hidden > 0 ? 'Calls on the air that this role is not shown.' : undefined}>
    <span role="status" className="sr-only">{hidden > 0 ? `Encrypted call in progress${green > 0 ? ', decrypted' : ''}` : ''}</span>
    <span aria-hidden="true">{hidden > 0 && <><Icon open={false} /> {text}</>}</span>
    {green > 0 && <EncryptionFlag decrypted count={hidden > 1 ? green : undefined} />}
  </p>;
}
