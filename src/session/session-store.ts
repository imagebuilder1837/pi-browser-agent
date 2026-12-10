import type { AssistantMessage, ImageContent, UserMessage } from '@earendil-works/pi-ai';
import type { CodemodeStore } from '../codemode/execute.ts';
import type { ModelRef } from '../providers/model-options.ts';
import type { ModelRequestError, QueueKind } from './run.ts';

export interface RunView {
  id: string;
  status: 'running' | 'stopping' | 'completed' | 'stopped' | 'interrupted' | 'failed';
  requestError?: ModelRequestError;
}
export type ToolRecord = { id: string; name: string } & (
  { status: 'intent' | 'started' } | { status: 'succeeded' | 'error'; text: string; images?: ImageContent[] }
);
export type HistoryEntry = { role: 'user'; id: string; message: UserMessage }
  | { role: 'assistant'; runId: string; message: AssistantMessage; tools: ToolRecord[] };
export interface QueuedMessage {
  id: string;
  text: string;
  kind: QueueKind;
  state: 'waiting' | 'taken' | 'returning' | 'review';
  returnId?: string;
}
export interface SessionRecord {
  id: string;
  model?: ModelRef;
  run?: RunView;
  history: HistoryEntry[];
  queue: QueuedMessage[];
  store: CodemodeStore;
}
export interface SessionStore {
  load(): Promise<SessionRecord[]>;
  save(session: SessionRecord, durability?: IDBTransactionDurability): Promise<void>;
}

export function sessionStore(): SessionStore {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('pi-browser-agent-sessions', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('sessions', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Session storage is unavailable'));
  });
  return {
    async load() {
      const db = await database;
      return new Promise((resolve, reject) => {
        const request = db.transaction('sessions').objectStore('sessions').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async save(session, durability) {
      const db = await database;
      return new Promise((resolve, reject) => {
        const tx = db.transaction('sessions', 'readwrite', { durability });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        // A whole Session is one transaction: a tool result and its store are visible together.
        tx.objectStore('sessions').put(session);
      });
    },
  };
}
