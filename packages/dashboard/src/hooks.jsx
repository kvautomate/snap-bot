import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { api, parseHash, navigate } from './api.js';

// ---------- toast ----------
let toastId = 0;
export function useToast() {
  const [toasts, setToasts] = useState([]);
  const push = useCallback((msg, kind = 'ok') => {
    const id = ++toastId;
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'err' ? 6000 : 3500);
  }, []);
  const view = (
    <>
      {toasts.map((t) => <div key={t.id} className={'toast ' + (t.kind === 'err' ? 'err' : '')}>{t.msg}</div>)}
    </>
  );
  return [push, view];
}

const ToastCtx = createContext(() => {});
export { ToastCtx };
export const useToastPush = () => useContext(ToastCtx);

// ---------- session ----------
export function useSession() {
  const [state, setState] = useState({ loading: true, user: null, workspaces: [] });
  const refresh = useCallback(async () => {
    try {
      const j = await api('/api/auth/me');
      setState({ loading: false, user: j.user, workspaces: j.workspaces || [] });
    } catch {
      setState({ loading: false, user: null, workspaces: [] });
    }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  return { ...state, refresh, setState };
}

// ---------- tiny hash router ----------
export function useRoute() {
  const [route, setRoute] = useState(parseHash());
  useEffect(() => {
    const fn = () => setRoute(parseHash());
    window.addEventListener('hashchange', fn);
    return () => window.removeEventListener('hashchange', fn);
  }, []);
  return route;
}

export { api, navigate };
