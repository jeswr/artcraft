import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { BOARD_DB_NAME, openBoardJournal, type BoardRecord } from './board-journal.js';

const account = { webId: 'https://pod.example/#me', ownerId: 'alice' };
const row: BoardRecord = {
  ...account, storageRoot: 'https://storage.example/', boardId: 'board', copyId: 'copy',
  state: 'active', attempts: 0, firstCopiedAt: 1, updatedAt: 1, createdAt: 1,
};

describe('the durable board journal', () => {
  it('accepts Replace only for the observed pair of validators and keeps them across reopen', async () => {
    const indexedDB = new IDBFactory();
    const first = { contentEtag: '"content"', descriptionEtag: '"first"' };
    const later = { ...first, descriptionEtag: '"later"' };
    const seen = { ...row, lastError: 'conflict', conflictVersion: first };
    const journal = await openBoardJournal({ indexedDB });
    await journal.create(seen);
    const current = await journal.patch(row.webId, row.storageRoot, row.boardId, { conflictVersion: later });
    if (!current) throw new Error('missing board');
    expect(await journal.resolveConflict(seen, 'replace')).toMatchObject({ applied: false, current: { conflictVersion: later } });
    expect(await journal.get(row.webId, row.storageRoot, row.boardId)).toMatchObject({ lastError: 'conflict' });
    expect(await journal.resolveConflict(current, 'replace')).toMatchObject({ applied: true });
    journal.close();

    const reopened = await openBoardJournal({ indexedDB });
    try {
      expect(await reopened.get(row.webId, row.storageRoot, row.boardId)).toMatchObject({
        confirmed: 'replace', conflictVersion: later,
      });
    } finally {
      reopened.close();
    }
  });

  it('upgrades a v1 journal and tombstones only the board owner across WebIDs and roots', async () => {
    const indexedDB = new IDBFactory();
    const records = [
      row, { ...row, storageRoot: 'https://new-root.example/', copyId: 'second-copy' },
      { ...row, storageRoot: 'https://bob.example/', ownerId: 'bob' },
      { ...row, webId: 'https://other.example/#me' },
    ];
    await seed(indexedDB, records);
    const journal = await openBoardJournal({ indexedDB, existingOnly: true });
    expect(await journal!.markDeleting(row.boardId, account.ownerId, 2)).toBe(3);
    for (const r of records) {
      const after = await journal!.get(r.webId, r.storageRoot, r.boardId);
      expect(after?.state).toBe(r.ownerId === account.ownerId ? 'deleting' : 'active');
    }
    journal!.close();
  });

  it('upgrades v2 delete markers even when their original copy has already been removed', async () => {
    const indexedDB = new IDBFactory();
    const olderPod = { ...row, webId: 'older-pod' };
    const otherOwner = { ...row, ownerId: 'bob' };
    await seed(indexedDB, [olderPod, otherOwner], [[row.webId, row.ownerId, row.boardId]]);
    const journal = await openBoardJournal({ indexedDB });
    expect(await journal.get(olderPod.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'deleting' });
    expect(await journal.get(otherOwner.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'active' });
    expect(await journal.create({ ...row, webId: 'new-pod' })).toEqual({ blocked: 'deleted' });
    journal.close();
  });

  it('leaves a damaged pairing aside and queues healthy copies of the same board', async () => {
    const indexedDB = new IDBFactory();
    const earlier = { ...row, webId: 'earlier-pod', copyId: 'earlier-copy' };
    await seed(indexedDB, [{ ...row, copyId: undefined }, earlier]);
    const journal = await openBoardJournal({ indexedDB });
    expect(await journal.copyStatus(row.boardId, row.ownerId)).toBe('damaged');
    await journal.markDeleting(row.boardId, row.ownerId, 42, 'Latest name');
    expect(await journal.copyStatus(row.boardId, row.ownerId)).toBe('damaged');
    expect(await journal.get(earlier.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'deleting', boardName: 'Latest name' });
    expect(await journal.create({ ...row, webId: 'new-pod' })).toEqual({ blocked: 'deleted' });
    journal.close();
  });

  it('keeps a scoped delete even before the first row exists and after another window reopens the journal', async () => {
    const indexedDB = new IDBFactory();
    const journal = await openBoardJournal({ indexedDB });
    await journal.markDeleting(row.boardId, account.ownerId, 2);
    journal.close();
    const otherWindow = await openBoardJournal({ indexedDB });
    expect(await otherWindow.create(row)).toEqual({ blocked: 'deleted' });
    expect(await otherWindow.create({ ...row, webId: 'another-webid' })).toEqual({ blocked: 'deleted' });
    expect(await otherWindow.list(row.webId, undefined)).toEqual([]);
    expect(await otherWindow.create({ ...row, ownerId: 'bob' })).toMatchObject({ created: true });
    otherWindow.close();
  });

  it('keeps a changed copy by ID while other pods still have pending deletes', async () => {
    const indexedDB = new IDBFactory();
    const journal = await openBoardJournal({ indexedDB });
    const other = { ...row, webId: 'other-webid', copyId: 'other-copy' };
    await journal.create(row);
    await journal.create(other);
    await journal.markDeleting(row.boardId, row.ownerId, 2);
    await journal.patch(row.webId, row.storageRoot, row.boardId, { lastError: 'conflict' });
    await journal.resolveConflict({ ...row, copyId: 'stale' }, 'keep');
    expect(await journal.get(row.webId, row.storageRoot, row.boardId)).toMatchObject({ lastError: 'conflict' });
    await journal.resolveConflict(row, 'keep');
    journal.close();
    const reopened = await openBoardJournal({ indexedDB });
    expect(await reopened.get(row.webId, row.storageRoot, row.boardId)).toBeUndefined();
    expect(await reopened.get(other.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'deleting' });
    expect(await reopened.create(row)).toEqual({ blocked: 'deleted' });
    reopened.close();
  });

  it('wakes another open connection after the fallback tombstone is durable', async () => {
    const indexedDB = new IDBFactory();
    const running = await openBoardJournal({ indexedDB });
    const fallback = await openBoardJournal({ indexedDB, existingOnly: true });
    try {
      await running.create(row);
      const notified = new Promise<void>((resolve) => running.onExternalDelete!(resolve));
      await fallback!.markDeleting(row.boardId, account.ownerId, 2);
      await notified;
      expect(await running.get(row.webId, row.storageRoot, row.boardId)).toMatchObject({ state: 'deleting' });
    } finally {
      running.close();
      fallback?.close();
    }
  });

  it('sets aside malformed pairings and retries, and bounds valid numeric attempt counts', async () => {
    const indexedDB = new IDBFactory();
    await seed(indexedDB, [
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
  it('reads writtenModifiedAt only as a whole number of milliseconds, and keeps a row written before the field (review finding 5)', async () => {
    const indexedDB = new IDBFactory();
    await seed(indexedDB, [
      { ...row, boardId: 'before-the-field' },
      { ...row, boardId: 'whole', writtenModifiedAt: 1_765_324_800_123 },
      { ...row, boardId: 'fraction', writtenModifiedAt: 1.5 },
      { ...row, boardId: 'text', writtenModifiedAt: '2026-12-10T00:00:00Z' },
      { ...row, boardId: 'not-a-number', writtenModifiedAt: Number.NaN },
    ]);
    const journal = await openBoardJournal({ indexedDB });
    const valid = await journal.list(row.webId, undefined);
    expect(valid.map((r) => r.boardId).sort()).toEqual(['before-the-field', 'whole']);
    expect(valid.find((r) => r.boardId === 'before-the-field')?.writtenModifiedAt).toBeUndefined();
    expect(valid.find((r) => r.boardId === 'whole')?.writtenModifiedAt).toBe(1_765_324_800_123);
    // A damaged row is set aside at its key, never replaced by a new copy.
    expect(await journal.get(row.webId, row.storageRoot, 'fraction')).toBeUndefined();
    expect(await journal.create({ ...row, boardId: 'text' })).toEqual({ blocked: 'damaged' });
    journal.close();
  });
});

async function seed(factory: IDBFactory, records: unknown[], oldMarkers?: string[][]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const open = factory.open(BOARD_DB_NAME, oldMarkers ? 2 : 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('boards', { keyPath: ['webId', 'storageRoot', 'boardId'] });
      store.createIndex('boardId', 'boardId');
      for (const record of records) store.put(record);
      if (oldMarkers) {
        const deleted = open.result.createObjectStore('deletedBoards');
        for (const key of oldMarkers) deleted.put(2, key);
      }
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
    open.onerror = () => reject(open.error);
  });
}
