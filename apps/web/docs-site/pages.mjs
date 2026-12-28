// SPDX-License-Identifier: GPL-3.0-or-later

export const production = 'https://dsdweb.inteser.xyz';
export const repository = 'https://github.com/ilazim/DSDWeb';
export const appTitle = 'DSDWeb — P25, DMR & NXDN digital voice decoder';
export const appDescription = 'Decode digital radio in Chrome or Edge with the open-source dsd-neo decoder, or try a P25 replay without radio hardware. Use an RTL-SDR or share a receiver with a phone.';

export const sections = [
  {
    title: 'Get on the air',
    pages: [
      ['quick-start', 'Start with a P25 replay', 'Decode a public P25 recording in Chrome or Edge. No radio hardware or account needed.', 'docs/guide/QUICK_START.md', 'web-monitor-graphite.png'],
      ['rtl-sdr', 'Set up an RTL-SDR', 'Connect a USB receiver with WebUSB, tune a channel, or use a network bridge.', 'docs/guide/RTL_SDR.md'],
      ['monitor', 'Use the Monitor', 'Read signal quality, plots and call activity, and capture audio from the browser decoder.', 'docs/guide/OPERATING_MONITOR.md', 'web-monitor-graphite.png'],
    ],
  },
  {
    title: 'Digital voice and trunking',
    pages: [
      ['dmr', 'DMR Tier II and Tier III', 'Set up conventional two-slot DMR, then follow a compatible Tier III trunked system.', 'docs/guide/DMR.md'],
      ['p25', 'P25 Phase 1 and Phase 2', 'Choose the right P25 preset, read control-channel activity, and follow voice grants.', 'docs/guide/P25.md'],
      ['protocols', 'Supported protocols and inputs', 'Check which decode presets and source types are available, and what has been verified.', 'docs/guide/PROTOCOLS.md'],
      ['trunking', 'Trunking and talkgroup lists', 'Set up channel maps, talkgroup policies and supported live tuning modes.', 'docs/guide/TRUNKING_AND_LISTS.md'],
      ['heard', 'Heard, recordings and export', 'Find systems, talkgroups and radio IDs, replay saved calls, and export an Excel workbook.', 'docs/guide/HEARD.md', 'web-heard.png'],
    ],
  },
  {
    title: 'Listen from another device',
    pages: [
      ['receiver-sharing', 'Share a receiver', 'Invite browser or Android listeners to a browser receiver over direct internet or a local HTTPS bridge.', 'docs/guide/RECEIVER_SHARING.md', 'mobile-remote-live.png'],
      ['headless-receiver', 'Run a headless receiver', 'Set up a private Windows or Linux x64 receiver, share a local replay, or opt in to direct internet signaling.', 'docs/guide/HEADLESS_RECEIVER.md', undefined, 'headless-builds'],
      ['android', 'DSDWeb Remote for Android', 'Get the public preview APK for Android 8+, join an invited receiver, and reconnect from saved access.', 'docs/guide/ANDROID.md', 'android-remote-connect.png'],
    ],
  },
  {
    title: 'Reference and support',
    pages: [
      ['troubleshooting', 'Troubleshooting', 'Fix common browser, SDR, audio, and receiver sharing problems.', 'docs/guide/TROUBLESHOOTING.md'],
      ['readme', 'Project README', 'Overview, screenshots, build instructions, contributions, dependencies and license.', 'README.md'],
    ],
  },
];

export const pages = sections.flatMap(({ title, pages }) => pages.map(([slug, label, description, source, image, sourceRef = 'main']) => ({
  slug, title: label, description, source, sourceRef, image, section: title, url: `/docs/${slug}/`,
})));
