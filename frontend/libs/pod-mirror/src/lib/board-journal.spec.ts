import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { BOARD_DB_NAME, openBoardJournal, type BoardRecord } from './board-journal.js';

const account = { webId: 'https://pod.example/#me', ownerId: 'alice' };
const row: BoardRecord = {
  ...account, storageRoot: 'https://storage.example/', boardId: 'board', copyId: 'copy',
  state: 'active', attempts: 0, firstCopiedAt: 1, updatedAt: 1, createdAt: 1,
};

describe('the durable board journal', () => {
  it('upgrades a v1 journal and tombstones only the deleting WebID and owner, across roots', async () => {
    const indexedDB = new IDBFactory();
    const records = [
      row, { ...row, storageRoot: 'https://new-root.example/', copyId: 'second-copy' },
      { ...row, storageRoot: 'https://bob.example/', ownerId: 'bob' },
      { ...row, webId: 'https://other.example/#me' },
    ];
    await seedV1(indexedDB, records);
    const journal = await openBoardJournal({ indexedDB, existingOnly: true });
    expect(await journal!.markDeleting(row.boardId, account, 2)).toBe(2);
    for (const r of records) {
      const after = await journal!.get(r.webId, r.storageRoot, r.boardId);
      expect(after?.state).toBe(r.webId === account.webId && r.ownerId === account.ownerId ? 'deleting' : 'active');
    }
    journal!.close();
  });

  it('keeps a scoped delete even before the first row exists and after another window reopens the journal', async () => {
    const indexedDB = new IDBFactory();
    const journal = await openBoardJournal({ indexedDB });
    await journal.markDeleting(row.boardId, account, 2);
    journal.close();
    const otherWindow = await openBoardJournal({ indexedDB });
    expect(await otherWindow.create(row)).toEqual({ blocked: 'deleted' });
    expect(await otherWindow.list(row.webId, undefined)).toEqual([]);
    expect(await otherWindow.create({ ...row, ownerId: 'bob' })).toMatchObject({ created: true });
    otherWindow.close();
  });

  it('wakes another open connection after the fallback tombstone is durable', async () => {
    const indexedDB = new IDBFactory();
    const running = await openBoardJournal({ indexedDB });
    const fallback = await openBoardJournal({ indexedDB, existingOnly: true });
    try {
      await running.create(row);
      const notified = new Promise<void>((resolve) => running.onExternalDelete!(resolve));
      await fallback!.markDeleting(row.boardId, account, 2);
      await notified;
      expect(await running.get(row.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'deleting' });
    } finally {
      running.close();
      fallback?.close();
    }
  });

  it('sets aside malformed pairings and retries, and bounds valid numeric attempt counts', async () => {
    const indexedDB = new IDBFactory();
    await seedV1(indexedDB, [
      { ...row, copyId: undefined }, { ...row, boardId: 'bad-count', attempts: 'many' },
      { ...row, boardId: 'bad-version', version: { contentEtag: '*' } },
      { ...row, boardId: 'large-count', attempts: Number.MAX_VALUE },
    ]);
    const journal = await openBoardJournal({ indexedDB });
    const valid = await journal.list(row.webId, undefined);
    expect(valid.map((r) => r.boardId)).toEqual(['large-count']);
    expect(valid[0]!.attempts).toBeGreaterThan(0);
    expect(valid[0]!.attempts).toBeLessThan(100);
    expect(await journal.get(row.webId, row.storageRoot, row.boardId)).toBeUndefined();
    expect(await journal.create(row)).toEqual({ blocked: 'damaged' });
    expect(await journal.patch(row.webId, row.storageRoot, row.boardId, { attempts: 0 })).toBeUndefined();
    journal.close();
  });
});

async function seedV1(factory: IDBFactory, records: unknown[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const open = factory.open(BOARD_DB_NAME, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('boards', { keyPath: ['webId', 'storageRoot', 'boardId'] });
      store.createIndex('boardId', 'boardId');
      for (const record of records) store.put(record);
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
    open.onerror = () => reject(open.error);
  });
}
