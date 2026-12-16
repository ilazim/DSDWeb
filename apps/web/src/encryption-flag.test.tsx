// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-or-later
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { algorithmText, encryptionCounts, keyIdText, unshownEncrypted } from './encryption';
import { EncryptionDetail, EncryptionFlag, EncryptionStatus } from './encryption-flag';

afterEach(cleanup);

const text = (element: Element | null) => element?.textContent ?? '';

test('green says Decrypted, red says Encrypted · not decrypted, each with an icon, a tooltip and help text', () => {
  const { container, rerender } = render(<EncryptionFlag decrypted />);
  const green = container.querySelector('.enc-flag')!;
  expect(text(green.querySelector('span'))).toBe('Decrypted');
  expect(green.getAttribute('data-decrypted')).toBe('true');
  expect(green.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  expect(green.getAttribute('title')).toMatch(/does not confirm the audio is intelligible/);
  expect(text(green)).not.toMatch(/verified|correct|valid/i);
  const greenIcon = green.querySelector('path')!.getAttribute('d');
  rerender(<EncryptionFlag decrypted={false} />);
  const red = container.querySelector('.enc-flag')!;
  expect(text(red.querySelector('span'))).toBe('Encrypted · not decrypted');
  expect(red.getAttribute('data-decrypted')).toBe('false');
  expect(red.getAttribute('title')).toMatch(/not playing for you/);
  // The two states differ by words and icon shape, not by colour alone.
  expect(red.querySelector('path')!.getAttribute('d')).not.toBe(greenIcon);
});

test('algorithm and key id are small secondary text, shown only when whole numbers in range', () => {
  const { container, rerender } = render(<EncryptionDetail call={{ enc_alg: 37, enc_kid: 1234 }} />);
  expect(text(container)).toBe('Algorithm 0x25 · Key ID 1234');
  rerender(<EncryptionDetail call={{ enc_alg: 256, enc_kid: -1 }} />);
  expect(container.innerHTML).toBe('');
  rerender(<EncryptionDetail call={{}} />);
  expect(container.innerHTML).toBe('');
  expect([algorithmText(0), algorithmText(255), algorithmText(1.5), algorithmText('37'), keyIdText(65535), keyIdText(65536), keyIdText(null)])
    .toEqual(['0x00', '0xFF', undefined, undefined, '65535', undefined, undefined]);
});

test('the quiet line is a calm status, not an error, and never says anything can be heard', () => {
  const { container, rerender } = render(<EncryptionStatus hidden={1} reserve />);
  expect(text(container)).toContain('Encrypted call in progress');
  expect(text(screen.getByRole('status'))).toBe('Encrypted call in progress');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(text(container)).not.toMatch(/listen|hear|audio|error|denied/i);
  rerender(<EncryptionStatus hidden={2} reserve />);
  expect(text(container)).toContain('2 encrypted calls in progress');
  // The announcement says the same thing for any count, so a change from one to two is not read out again.
  expect(text(screen.getByRole('status'))).toBe('Encrypted call in progress');
});

test('an anonymous green appears with the quiet line when a key is applied, with a count for several, and never names a call', () => {
  const { container, rerender } = render(<EncryptionStatus hidden={1} decrypted={0} reserve />);
  expect(container.querySelector('.enc-flag')).toBeNull();
  rerender(<EncryptionStatus hidden={1} decrypted={1} reserve />);
  const one = container.querySelector('.enc-flag')!;
  expect(one.getAttribute('data-decrypted')).toBe('true');
  expect(text(one.querySelector('span'))).toBe('Decrypted');
  expect(text(screen.getByRole('status'))).toBe('Encrypted call in progress, decrypted');
  rerender(<EncryptionStatus hidden={3} decrypted={2} reserve />);
  expect(text(container.querySelector('.enc-flag span'))).toBe('Decrypted · 2');
  expect(text(container)).toContain('3 encrypted calls in progress');
  // More decrypted than present cannot be shown.
  rerender(<EncryptionStatus hidden={1} decrypted={5} reserve />);
  expect(text(container.querySelector('.enc-flag span'))).toBe('Decrypted');
  expect(text(container)).not.toMatch(/TG|Slot|Radio|Algorithm|Key ID/);
});

test('the quiet line keeps its place while idle, so it appearing moves nothing', () => {
  const { container, rerender } = render(<EncryptionStatus hidden={0} reserve />);
  const line = container.querySelector('.enc-status')!;
  expect(line.getAttribute('data-active')).toBe('false');
  expect(text(line)).toBe('');
  expect(text(screen.getByRole('status'))).toBe('');
  rerender(<EncryptionStatus hidden={1} reserve />);
  expect(container.querySelector('.enc-status')).toBe(line);
  expect(line.getAttribute('data-active')).toBe('true');
  // A role that sees the encrypted calls as calls has no quiet line to reserve space for.
  rerender(<EncryptionStatus hidden={0} reserve={false} />);
  expect(container.innerHTML).toBe('');
});

test('counts from the host are read defensively', () => {
  expect(encryptionCounts({ encrypted: 2, decrypted: 1 })).toEqual({ encrypted: 2, decrypted: 1 });
  expect(encryptionCounts({ encrypted: 1, decrypted: 5 })).toEqual({ encrypted: 1, decrypted: 1 });
  for (const bad of [{}, { encrypted: 0 }, { encrypted: -1 }, { encrypted: 1.5 }, { encrypted: '2' }, { encrypted: 1e9 }, { encrypted: null }]) {
    expect(encryptionCounts(bad)).toBeUndefined();
  }
  expect(encryptionCounts({ encrypted: 1, decrypted: 'x' })).toEqual({ encrypted: 1, decrypted: 0 });
});

test('the quiet line counts only the encrypted calls that the role is not shown as calls', () => {
  expect(unshownEncrypted(undefined, [])).toBe(0);
  expect(unshownEncrypted({ encrypted: 2, decrypted: 0 }, [])).toBe(2);
  expect(unshownEncrypted({ encrypted: 2, decrypted: 1 }, [{ state: 2, enc: true }])).toBe(1);
  expect(unshownEncrypted({ encrypted: 1, decrypted: 1 }, [{ state: 2, enc: true }, { state: 2, enc: true }])).toBe(0);
  expect(unshownEncrypted({ encrypted: 1, decrypted: 0 }, [{ state: 3, enc: true }, { state: 2, enc: false }])).toBe(1);
});
