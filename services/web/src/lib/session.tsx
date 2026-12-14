import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, onSessionEnded, post, refreshSession, setAccessToken } from './api';

export interface RoleGrant { role: string; bu_ids: string[] | null }
export interface Me { user_id: string; email: string; display_name: string; theme?: string; roles: RoleGrant[]; permissions?: string[]; tenant?: any; person_id?: string | null }

interface Session {
  me: Me | null;
  ready: boolean;
  signIn: (tenant: string, email: string, password: string) => Promise<void>;
  signInWithIdToken: (tenant: string, idToken: string) => Promise<void>;
  signInWithOidcCode: (tenant: string, payload: { code: string; code_verifier: string; redirect_uri: string; nonce?: string }) => Promise<void>;
  signOut: () => Promise<void>;
  can: (perm: string) => boolean;
  hasRole: (role: string) => boolean;
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const loadMe = useCallback(async () => { setMe(await api<Me>('/v1/me')); }, []);
  useEffect(() => {
    onSessionEnded(() => setMe(null));
    (async () => {
      try { if (await refreshSession()) await loadMe(); } catch { /* signed out */ }
      setReady(true);
    })();
  }, [loadMe]);
  const value = useMemo<Session>(() => ({
    me, ready,
    signIn: async (tenant, email, password) => {
      const r = await api<any>('/v1/auth/login', { method: 'POST', body: { tenant: tenant || undefined, email, password } });
      setAccessToken(r.access_token);
      await loadMe();
    },
    signInWithIdToken: async (tenant, idToken) => {
      const r = await api<any>('/v1/auth/oidc/exchange', { method: 'POST', body: { tenant: tenant || undefined, id_token: idToken } });
      setAccessToken(r.access_token);
      await loadMe();
    },
    signInWithOidcCode: async (tenant, payload) => {
      const r = await api<any>('/v1/auth/oidc/exchange', { method: 'POST', body: { tenant: tenant || undefined, ...payload } });
      setAccessToken(r.access_token);
      await loadMe();
    },
    signOut: async () => {
      try { await post('/v1/auth/logout'); } catch { /* ignore */ }
      setAccessToken(null);
      setMe(null);
    },
    can: (perm) => !!me && (me.permissions ? me.permissions.includes(perm) : me.roles.some((r) => r.role === 'tenant_admin')),
    hasRole: (role) => !!me && me.roles.some((r) => r.role === role)
  }), [me, ready, loadMe]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession outside SessionProvider');
  return s;
}
