// The real run of the first-ten-minutes snippet (5.24.3, clean HOME) that the home page's terminal replays.
export type TranscriptLine = { kind: 'cmd' | 'ok' | 'serve'; text: string; pause: number };

export const transcript: TranscriptLine[] = [
  { kind: 'cmd', pause: 520, text: 'mkdir weth-nest && cd weth-nest' },
  { kind: 'cmd', pause: 520, text: 'nuthatch init 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 --chain mainnet --alias weth' },
  { kind: 'ok', pause: 140, text: 'ABI resolved via Sourcify' },
  { kind: 'ok', pause: 320, text: "scaffolded nest 'weth' (1 contract(s), 4 table(s)) in ." },
  { kind: 'cmd', pause: 520, text: 'nuthatch dev --detach --wait-rows --backfill 300' },
  { kind: 'serve', pause: 160, text: 'nuthatch dev is serving at http://127.0.0.1:8288' },
  { kind: 'cmd', pause: 520, text: 'nuthatch sql "SELECT count(*) FROM weth__transfer"' },
  { kind: 'ok', pause: 200, text: 'count_star(): 971 (1 row)' },
];

export const prefix = { cmd: '$', ok: '✓', serve: '●' } as const;

