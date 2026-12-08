import { authorizationIssuer } from './openai-addresses.ts';

export interface AuthorizationTabRequest { attemptId: string; redirect: string; url: string }
export type AuthorizationEvent = { kind: 'authorization-closed'; attemptId: string } | {
  kind: 'authorization-callback'; attemptId: string; state: string | null; code: string | null;
  clientId: string | null; ambiguousClientId?: boolean; denied: boolean;
};

interface AuthorizationTabState {
  reservedIds: number[];
  closedAttemptId?: string;
  active?: { tabId: number; attemptId: string; redirect: string };
}

const key = 'authorization-tabs';

export function authorizationTabs(notify: (event: AuthorizationEvent) => void) {
  let serial: Promise<unknown> = Promise.resolve();
  function ordered<T>(operation: () => Promise<T>) {
    const result = serial.then(operation);
    serial = result.catch(() => {});
    return result;
  }
  async function read(): Promise<AuthorizationTabState> {
    return (await chrome.storage.session.get(key))[key] as AuthorizationTabState | undefined ?? { reservedIds: [] };
  }
  const write = (state: AuthorizationTabState) => chrome.storage.session.set({ [key]: state });

  const closed = (state: AuthorizationTabState, attemptId: string) => write({ reservedIds: state.reservedIds, closedAttemptId: attemptId });

  async function close(state: AuthorizationTabState) {
    if (!state.active) return;
    const { tabId, attemptId } = state.active;
    await chrome.tabs.remove(tabId);
    await closed(state, attemptId);
  }

  chrome.tabs.onRemoved.addListener(tabId => {
    void ordered(async () => {
      const state = await read();
      if (state.active?.tabId !== tabId) return;
      await closed(state, state.active.attemptId);
      notify({ kind: 'authorization-closed', attemptId: state.active.attemptId });
    }).catch(() => {});
  });

  chrome.tabs.onReplaced.addListener((added, removed) => {
    void ordered(async () => {
      const state = await read();
      if (!state.reservedIds.includes(removed)) return;
      await write({ ...state, reservedIds: [...state.reservedIds, added], active: state.active?.tabId === removed
        ? { ...state.active, tabId: added } : state.active });
    }).catch(() => {});
  });

  chrome.tabs.onUpdated.addListener((tabId, { url }) => {
    if (!url) return;
    void ordered(async () => {
      const { active } = await read();
      if (active?.tabId !== tabId) return;
      const candidate = new URL(url);
      if (candidate.origin + candidate.pathname !== active.redirect || candidate.hash || candidate.username || candidate.password) return;
      const params = candidate.searchParams;
      const one = (name: string) => params.getAll(name).length === 1 ? params.get(name) : null;
      notify({ kind: 'authorization-callback', attemptId: active.attemptId, state: one('state'),
        code: one('code'), clientId: one('client_id'), ambiguousClientId: params.getAll('client_id').length > 1,
        denied: params.has('error') });
    }).catch(() => {});
  });

  return {
    // Keep retired IDs reserved for this browser session: a concurrent Tabs query can have seen the tab before removal.
    protectedIds: () => ordered(async () => new Set((await read()).reservedIds)),
    closeOrphan: (attemptId: string) => ordered(async () => {
      const state = await read();
      if (state.active?.attemptId === attemptId) { await close(state); return true; }
      return state.closedAttemptId === attemptId;
    }),
    close: (attemptId: string) => ordered(async () => {
      const state = await read();
      if (state.active?.attemptId === attemptId) await close(state);
    }),
    open: ({ attemptId, redirect, url }: AuthorizationTabRequest) => ordered(async () => {
      const state = await read();
      if (state.active) throw new Error('An authorization tab is already open');
      const authorize = new URL(url);
      if (authorize.origin !== authorizationIssuer || authorize.pathname !== '/api/accounts/authorize') {
        throw new Error('Unexpected authorization endpoint');
      }
      const { id: tabId } = await chrome.tabs.create({ url: 'about:blank', active: true });
      if (tabId === undefined) throw new Error('Unable to create authorization tab');
      const registered = { reservedIds: [...state.reservedIds, tabId], active: { tabId, attemptId, redirect } };
      try {
        await write(registered);
        await chrome.tabs.update(tabId, { url });
      } catch (error) {
        await close(registered).catch(() => {});
        throw error;
      }
    }),
  };
}
