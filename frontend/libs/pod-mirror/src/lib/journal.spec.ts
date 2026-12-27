import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { DB_NAME, DB_VERSION, JournalError, upgradeJournal, type JournalRecord, type MirrorJournal, openMirrorJournal, createMemoryMirrorJournal } from './journal.js';
const ACCOUNT = { webId: 'https://alice.example/profile/card#me', username: 'alice_hosted' };

const OTHER_USER = { webId: ACCOUNT.webId, username: 'someone_else' };
const OTHER_POD = { webId: 'https://bob.example/profile/card#me', username: ACCOUNT.username };

const record = (account = ACCOUNT, token = 'm_1', extra: Partial<JournalRecord> = {}): JournalRecord => ({
  ...account,
  token,
  state: 'pending',
  attempts: 0,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const open = (factory: IDBFactory) => openMirrorJournal({ indexedDB: factory, keyRange: IDBKeyRange });

const open1: MirrorJournal[] = [];
afterEach(() => {
  for (const j of open1.splice(0)) j.close();
});

describe.each([
  ['indexeddb', async (factory: IDBFactory) => open(factory)],
  ['memory', async () => createMemoryMirrorJournal()],
] as const)('%s journal', (_name, make) => {
  const fresh = async () => {
    const journal = await make(new IDBFactory());
    open1.push(journal);
    return journal;
  };

  it('keeps write versions out of pending deletes and scopes them to the pod until forgotten', async () => {
    const journal = await fresh();
    const here = journal.deletesFor(ACCOUNT.webId, 'https://p/');
    const other = journal.deletesFor(OTHER_POD.webId, 'https://p/');
    await here.recordWrite('picture', '"v1"');
    expect(await here.list()).toEqual([]);
    expect(await other.writtenVersion('picture')).toBeUndefined();
    expect(await journal.deletesFor(ACCOUNT.webId, 'https://p/').writtenVersion('picture')).toBe('"v1"');
    await journal.forgetAccount(ACCOUNT);
    expect(await here.writtenVersion('picture')).toBeUndefined();
  });

  it('keys records by web id, hosted username and token', async () => {
    const journal = await fresh();
    await journal.create(record(ACCOUNT, 'm_1', { attempts: 1 }));
    await journal.create(record(OTHER_USER, 'm_1', { attempts: 2 }));
    await journal.create(record(OTHER_POD, 'm_1', { attempts: 3 }));
    expect((await journal.get(ACCOUNT, 'm_1'))?.attempts).toBe(1);
    expect((await journal.get(OTHER_USER, 'm_1'))?.attempts).toBe(2);
    expect((await journal.get(OTHER_POD, 'm_1'))?.attempts).toBe(3);
    expect(await journal.list(ACCOUNT)).toHaveLength(1);
  });

  it('compares pod addresses in canonical form, whatever spelling a record or a lookup uses', async () => {
    const journal = await fresh();
    await journal.create(record(ACCOUNT, 'm_1', { state: 'saved', descriptionUrl: 'https://POD.example:443/jos\u00e9/d' }));
    expect((await journal.get(ACCOUNT, 'm_1'))?.descriptionUrl).toBe('https://pod.example/jos%C3%A9/d');
    expect(await journal.isPairedElsewhere('https://pod.example/jos%C3%A9/d')).toBe(true);
    expect(await journal.isPairedElsewhere('https://Pod.example/jos\u00e9/d')).toBe(true);
    await journal.update(ACCOUNT, 'm_1', { descriptionUrl: 'https://pod.example:443/x y' }, 2);
    expect(await journal.isPairedElsewhere('https://pod.example/x%20y')).toBe(true);
    expect(await journal.isPairedElsewhere('https://pod.example/jos%C3%A9/d')).toBe(false);
  });

  it('says whether another record, of any hosted account or WebID, pairs with a pod copy', async () => {
    const journal = await fresh();
    const url = 'https://pod/lib/2026/06/hash';
    await journal.create(record(ACCOUNT, 'm_1', { state: 'saved', descriptionUrl: url }));
    expect(await journal.isPairedElsewhere(url, { ...ACCOUNT, token: 'm_1' })).toBe(false);
    // The same account, another token: same bytes held twice.
    await journal.create(record(ACCOUNT, 'm_2', { state: 'saved', descriptionUrl: url }));
    expect(await journal.isPairedElsewhere(url, { ...ACCOUNT, token: 'm_1' })).toBe(true);
    // Without a token the whole account is left out.
    expect(await journal.isPairedElsewhere(url, ACCOUNT)).toBe(false);
    expect(await journal.isPairedElsewhere(url, OTHER_USER)).toBe(true);
    await journal.remove(ACCOUNT, 'm_2');
    // Another hosted account on the same pod, and another WebID.
    await journal.create(record(OTHER_USER, 'm_1', { state: 'saved', descriptionUrl: url }));
    expect(await journal.isPairedElsewhere(url, { ...ACCOUNT, token: 'm_1' })).toBe(true);
    await journal.remove(OTHER_USER, 'm_1');
    await journal.create(record(OTHER_POD, 'm_1', { state: 'pending', descriptionUrl: url }));
    expect(await journal.isPairedElsewhere(url, { ...ACCOUNT, token: 'm_1' })).toBe(true);
    // A different copy, and a record that is itself being removed, do not count.
    expect(await journal.isPairedElsewhere('https://pod/lib/2026/06/other', { ...ACCOUNT, token: 'm_1' })).toBe(false);
    await journal.update(OTHER_POD, 'm_1', { state: 'removing' }, 5);
    expect(await journal.isPairedElsewhere(url, { ...ACCOUNT, token: 'm_1' })).toBe(false);
  });

  it('keeps import entries per account, replaces by hash, and forgets them with the account', async () => {
    const journal = await fresh();
    const entry = (account = ACCOUNT, sha256 = 'aa') => ({ ...account, sha256, descriptionUrl: 'https://pod/lib/2026/06/a', state: 'uploading' as const, createdAt: 1, updatedAt: 1 });
    await journal.putImport(entry());
    await journal.putImport(entry(OTHER_USER));
    await journal.putImport({ ...entry(), state: 'done', token: 'm_1', updatedAt: 2 });
    expect(await journal.getImport(ACCOUNT, 'aa')).toMatchObject({ state: 'done', token: 'm_1' });
    expect(await journal.listImports(ACCOUNT)).toHaveLength(1);
    expect(await journal.getImport(OTHER_USER, 'aa')).toMatchObject({ state: 'uploading' });
    await journal.forgetAccount(ACCOUNT);
    expect(await journal.listImports(ACCOUNT)).toEqual([]);
    expect(await journal.listImports(OTHER_USER)).toHaveLength(1);
    await journal.removeImport(OTHER_USER, 'aa');
    expect(await journal.getImport(OTHER_USER, 'aa')).toBeUndefined();
  });

  it('creates only when absent and never overwrites', async () => {
    const journal = await fresh();
    expect((await journal.create(record())).created).toBe(true);
    const again = await journal.create(record(ACCOUNT, 'm_1', { state: 'failed' }));
    expect(again.created).toBe(false);
    expect(again.record.state).toBe('pending');
  });

  it('merges a patch, clears undefined fields and stamps the time', async () => {
    const journal = await fresh();
    await journal.create(record(ACCOUNT, 'm_1', { lastError: 'offline', nextAttemptAt: 99 }));
    const next = await journal.update(ACCOUNT, 'm_1', { state: 'saved', descriptionUrl: 'https://p/d', lastError: undefined, nextAttemptAt: undefined }, 500);
    expect(next).toMatchObject({ state: 'saved', descriptionUrl: 'https://p/d', updatedAt: 500, createdAt: 1 });
    expect(next).not.toHaveProperty('lastError');
    expect(await journal.update(ACCOUNT, 'm_missing', { state: 'saved' }, 1)).toBeUndefined();
  });

  it('sets the baseline once per account and keeps walk state apart from it', async () => {
    const journal = await fresh();
    expect(await journal.getAccountState(ACCOUNT)).toBeUndefined();
    const first = { kind: 'item', token: 'm_9', createdAt: 100 } as const;
    expect(await journal.ensureBaseline(ACCOUNT, first)).toEqual(first);
    expect(await journal.ensureBaseline(ACCOUNT, { kind: 'empty' })).toEqual(first);
    expect(await journal.ensureBaseline(OTHER_USER, { kind: 'empty' })).toEqual({ kind: 'empty' });
    await journal.updateAccountState(ACCOUNT, { mark: { token: 'm_10', createdAt: 200 }, bytesEverOk: true, confirmedPrivate: ['https://p/lib/'] });
    await journal.updateAccountState(ACCOUNT, { bytesEverOk: undefined });
    expect(await journal.getAccountState(ACCOUNT)).toEqual({ baseline: first, mark: { token: 'm_10', createdAt: 200 }, confirmedPrivate: ['https://p/lib/'] });
  });

  it('forgetting an account purges its records, state and delete entries and no other account', async () => {
    const journal = await fresh();
    await journal.create(record(ACCOUNT, 'm_1'));
    await journal.create(record(OTHER_USER, 'm_2'));
    await journal.ensureBaseline(ACCOUNT, { kind: 'empty' });
    await journal.ensureBaseline(OTHER_USER, { kind: 'empty' });
    await journal.deletesFor(ACCOUNT.webId, 'https://p/').put({ descriptionUrl: 'https://p/d', shardUrl: 'https://p/', phase: 'intent' });
    await journal.deletesFor(OTHER_POD.webId, 'https://q/').put({ descriptionUrl: 'https://q/d', shardUrl: 'https://q/', phase: 'intent' });
    await journal.forgetAccount(ACCOUNT);
    expect(await journal.list(ACCOUNT)).toEqual([]);
    expect(await journal.getAccountState(ACCOUNT)).toBeUndefined();
    expect(await journal.deletesFor(ACCOUNT.webId, 'https://p/').list()).toEqual([]);
    expect(await journal.list(OTHER_USER)).toHaveLength(1);
    expect(await journal.getAccountState(OTHER_USER)).toEqual({ baseline: { kind: 'empty' } });
    // Another account's half-finished delete is still there.
    expect((await journal.deletesFor(OTHER_POD.webId, 'https://q/').list()).map((e) => e.descriptionUrl)).toEqual(['https://q/d']);
  });

  it('keeps one delete journal per WebID and storage', async () => {
    const journal = await fresh();
    const a = journal.deletesFor(ACCOUNT.webId, 'https://p/');
    const b = journal.deletesFor(ACCOUNT.webId, 'https://other-storage/');
    await a.put({ descriptionUrl: 'https://p/x', shardUrl: 'https://p/', phase: 'intent' });
    await b.put({ descriptionUrl: 'https://p/x', shardUrl: 'https://p/', phase: 'deleted' });
    expect((await a.list()).map((e) => e.phase)).toEqual(['intent']);
    await a.delete('https://p/x');
    expect(await a.list()).toEqual([]);
    expect(await b.list()).toHaveLength(1);
  });

  it('keeps the delete journal as the pod-media-store expects', async () => {
    const journal = await fresh();
    const deletes = journal.deletesFor(ACCOUNT.webId, 'https://p/');
    await deletes.put({ descriptionUrl: 'https://p/a', shardUrl: 'https://p/', phase: 'intent' });
    await deletes.put({ descriptionUrl: 'https://p/a', shardUrl: 'https://p/', phase: 'deleted', binaryUrl: 'https://p/a.png' });
    await deletes.put({ descriptionUrl: 'https://p/b', shardUrl: 'https://p/' });
    expect(await deletes.list()).toHaveLength(2);
    await deletes.delete('https://p/a');
    await deletes.delete('https://p/never');
    expect((await deletes.list()).map((e) => e.descriptionUrl)).toEqual(['https://p/b']);
  });
});

describe('indexeddb journal durability', () => {
  it('survives close and reopen, including the delete journal', async () => {
    const factory = new IDBFactory();
    const first = await open(factory);
    await first.create(record(ACCOUNT, 'm_1', { state: 'saved', descriptionUrl: 'https://p/d' }));
    await first.ensureBaseline(ACCOUNT, { kind: 'item', token: 'm_5', createdAt: 42 });
    await first.deletesFor(ACCOUNT.webId, 'https://p/').put({ descriptionUrl: 'https://p/x', shardUrl: 'https://p/', phase: 'intent' });
    first.close();
    const second = await open(factory);
    open1.push(second);
    expect((await second.get(ACCOUNT, 'm_1'))?.descriptionUrl).toBe('https://p/d');
    expect((await second.getAccountState(ACCOUNT))?.baseline).toEqual({ kind: 'item', token: 'm_5', createdAt: 42 });
    expect(await second.deletesFor(ACCOUNT.webId, 'https://p/').list()).toHaveLength(1);
  });

  it('runs the upgrade over a database that already holds some stores without losing rows', async () => {
    const factory = new IDBFactory();
    const prior = await openRaw(factory, 1, (db) => {
      db.createObjectStore('items', { keyPath: ['webId', 'username', 'token'] });
      // What version 1 also held: a clock-based watermark and one unscoped delete store.
      db.createObjectStore('watermarks', { keyPath: ['webId', 'username'] });
      db.createObjectStore('deletes', { keyPath: 'descriptionUrl' });
    });
    await new Promise<void>((resolve) => {
      const tx = prior.transaction('items', 'readwrite');
      tx.objectStore('items').put(record(ACCOUNT, 'm_old', { state: 'saved' }));
      tx.oncomplete = () => resolve();
    });
    prior.close();
    const upgraded = await openRaw(factory, 2, (db) => upgradeJournal(db, 1));
    expect(Array.from(upgraded.objectStoreNames).sort()).toEqual(['accounts', 'deletes', 'imports', 'items']);
    const rows = await new Promise<unknown[]>((resolve) => {
      const req = upgraded.transaction('items').objectStore('items').getAll();
      req.onsuccess = () => resolve(req.result);
    });
    expect(rows).toHaveLength(1);
    upgraded.close();
  });

  it('adds the pod-copy index to a version 2 database and keeps its rows', async () => {
    const factory = new IDBFactory();
    const prior = await openRaw(factory, 2, (db) => upgradeJournal(db, 0));
    await new Promise<void>((resolve) => {
      const tx = prior.transaction('items', 'readwrite');
      tx.objectStore('items').put(record(ACCOUNT, 'm_old', { state: 'saved', descriptionUrl: 'https://p/d' }));
      tx.oncomplete = () => resolve();
    });
    prior.close();
    const journal = await open(factory);
    open1.push(journal);
    expect((await journal.get(ACCOUNT, 'm_old'))?.descriptionUrl).toBe('https://p/d');
    expect(await journal.isPairedElsewhere('https://p/d', { ...ACCOUNT, token: 'other' })).toBe(true);
  });

  it('rewrites the addresses of an older database to the canonical form, so a canonical lookup finds them', async () => {
    const factory = new IDBFactory();
    const prior = await openRaw(factory, 2, (db) => upgradeJournal(db, 0));
    await new Promise<void>((resolve) => {
      const tx = prior.transaction('items', 'readwrite');
      tx.objectStore('items').put(record(ACCOUNT, 'm_old', { state: 'saved', descriptionUrl: 'https://POD.example:443/jos\u00e9/d', lastDescriptionUrl: 'https://POD.example:443/jos\u00e9/e' }));
      tx.oncomplete = () => resolve();
    });
    prior.close();
    const journal = await open(factory);
    open1.push(journal);
    expect(await journal.get(ACCOUNT, 'm_old')).toMatchObject({ descriptionUrl: 'https://pod.example/jos%C3%A9/d', lastDescriptionUrl: 'https://pod.example/jos%C3%A9/e' });
    expect(await journal.isPairedElsewhere('https://pod.example/jos%C3%A9/d')).toBe(true);
  });

  it('tells whoever holds the journal when another window upgrades the database, and every call then fails closed', async () => {
    const factory = new IDBFactory();
    const journal = await open(factory);
    await journal.create(record());
    let told = 0;
    journal.onClose?.(() => told++);
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(DB_NAME, DB_VERSION + 1);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    expect(told).toBe(1);
    await expect(journal.get(ACCOUNT, 'm_1')).rejects.toBeInstanceOf(Error);
  });

  it('does not leak a connection from an open that was blocked: a later upgrade is not held up by it', async () => {
    const factory = new IDBFactory();
    // A window that does not close on versionchange (an older build) holds version 2.
    const old = await openRaw(factory, 2, (db) => upgradeJournal(db, 0));
    await expect(open(factory)).rejects.toMatchObject({ name: 'JournalError', kind: 'blocked' });
    old.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const outcome = await new Promise<string>((resolve) => {
      const req = factory.open(DB_NAME, DB_VERSION + 1);
      req.onblocked = () => resolve('blocked');
      req.onsuccess = () => {
        req.result.close();
        resolve('opened');
      };
    });
    expect(outcome).toBe('opened');
  });

  it('refuses a database written by a newer version, with a closed error', async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve) => {
      const req = factory.open(DB_NAME, 7);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
    });
    await expect(open(factory)).rejects.toMatchObject({ name: 'JournalError', kind: 'newer-version' });
  });

  it('reports unavailable when there is no IndexedDB', async () => {
    await expect(openMirrorJournal({ indexedDB: undefined, keyRange: undefined })).rejects.toBeInstanceOf(JournalError);
  });

  it('closes itself when another window asks for a version change', async () => {
    const factory = new IDBFactory();
    const journal = await open(factory);
    await journal.create(record());
    // A newer window upgrading must not be blocked by this one.
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(DB_NAME, DB_VERSION + 1);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('blocked'));
    });
  });
});

function openRaw(factory: IDBFactory, version: number, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, version);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
