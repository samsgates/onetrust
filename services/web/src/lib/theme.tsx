import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';
interface Theme { pref: ThemePref; dark: boolean; setPref: (p: ThemePref) => void; toggle: () => void }
const Ctx = createContext<Theme | null>(null);

const media = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null);

export function ThemeProvider({ children, serverPref, onChange }: { children: ReactNode; serverPref?: ThemePref | null; onChange?: (p: ThemePref) => void }) {
  const [pref, setPrefState] = useState<ThemePref>(() => (localStorage.getItem('theme') as ThemePref) || 'system');
  const [systemDark, setSystemDark] = useState<boolean>(() => !!media()?.matches);
  useEffect(() => {
    if (serverPref && ['light', 'dark', 'system'].includes(serverPref)) {
      localStorage.setItem('theme', serverPref);
      setPrefState(serverPref);
    }
  }, [serverPref]);
  useEffect(() => {
    const m = media();
    if (!m) return;
    const fn = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    m.addEventListener('change', fn);
    return () => m.removeEventListener('change', fn);
  }, []);
  const dark = pref === 'dark' || (pref === 'system' && systemDark);
  useEffect(() => { document.documentElement.classList.toggle('dark', dark); }, [dark]);
  const value = useMemo<Theme>(() => ({
    pref, dark,
    setPref: (p) => { localStorage.setItem('theme', p); setPrefState(p); onChange?.(p); },
    toggle: () => { const p: ThemePref = dark ? 'light' : 'dark'; localStorage.setItem('theme', p); setPrefState(p); onChange?.(p); }
  }), [pref, dark, onChange]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTheme(): Theme {
  const t = useContext(Ctx);
  if (!t) throw new Error('useTheme outside ThemeProvider');
  return t;
}
