// Stroke icons from the prototype's side navigation (24px grid, 1.75 stroke).
const P: Record<string, string> = {
  overview: 'M3 12h4l3-8 4 16 3-8h4',
  agents: 'M12 3a4 4 0 110 8 4 4 0 010-8zM4 21c0-4 4-6 8-6s8 2 8 6',
  ledger: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  contract: 'M7 3h8l4 4v14H7zM11 11h6M11 15h6',
  intake: 'M4 4h16v6H4zM4 14h16v6H4z',
  policies: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  compliance: 'M5 12l4 4 10-10',
  guardrails: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
  identity: 'M15 7a3 3 0 11-6 0 3 3 0 016 0zM5 21v-2a5 5 0 015-5h4M17 14v3M17 21h.01M20 17a3 3 0 10-6 0',
  observe: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 110 6 3 3 0 010-6z',
  cost: 'M12 2v20M17 6H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6',
  change: 'M20 4v5h-5M4 20v-5h5M4 12a8 8 0 0114-5l2 2M20 12a8 8 0 01-14 5l-2-2',
  portfolio: 'M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z',
  integrations: 'M9 7V3M15 7V3M7 7h10v5a5 5 0 01-10 0zM12 17v4',
  mcp: 'M4 5h16v5H4zM4 14h16v5H4zM8 7.5h.01M8 16.5h.01M12 10v4',
  inbox: 'M4 4h16v12h-5l-3 3-3-3H4z',
  admin: 'M12 8a4 4 0 100 8 4 4 0 000-8zM3 12h2M19 12h2M12 3v2M12 19v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4',
  search: 'M11 4a7 7 0 110 14 7 7 0 010-14zM21 21l-5-5',
  bell: 'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20a2 2 0 004 0',
  sun: 'M12 7a5 5 0 110 10 5 5 0 010-10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  moon: 'M21 13A9 9 0 1111 3a7 7 0 0010 10z',
  check: 'M5 12l5 5L20 7',
  plus: 'M12 5v14M5 12h14',
  download: 'M12 4v12M6 10l6 6 6-6M4 20h16',
  pause: 'M8 5v14M16 5v14',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  copy: 'M9 9h11v11H9zM5 15H4a1 1 0 01-1-1V4a1 1 0 011-1h10a1 1 0 011 1v1',
  chevron: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12M18 6L6 18',
  rollback: 'M9 14l-5-5 5-5M4 9h10.5a5.5 5.5 0 010 11H11',
  live: 'M12 10a2 2 0 110 4 2 2 0 010-4zM8.5 8.5a5 5 0 000 7M15.5 8.5a5 5 0 010 7M5.6 5.6a9 9 0 000 12.8M18.4 5.6a9 9 0 010 12.8',
  cube: 'M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10',
  play: 'M7 4l13 8-13 8z',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  shrink: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5'
};

export function Icon({ name, size = 18 }: { name: keyof typeof P | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[name] ?? P.overview} />
    </svg>
  );
}
