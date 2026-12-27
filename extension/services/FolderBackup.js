import Dexie from '../vendor/dexie.js';
import Storage, {inspectBackupZip} from '../storage.js';
import {ArchiveError, digest, findFile, matchesLibrary, publishArchive, readIndex, restoreArchive,
    summary, verifyArchive} from './FolderArchive.js';
import {applyMerge, planMerge} from './FolderMerge.js';

export const LIBRARY_LOCK = 'tofu.backup.runner';
const LEGACY = 'tofu-db-backup.zip';
const ACCESS = {mode: 'readwrite'};

// Directory handles require structured cloning. Keep the capability outside
// both the exported databases and chrome.storage (including sync).
async function connection(value) {
    const db = new Dexie('tofu-folder');
    db.version(1).stores({settings: 'key'});
    try {
        if (value === undefined) return await db.settings.get('destination');
        if (value === null) await db.settings.delete('destination');
        else await db.settings.put({...value, key: 'destination'});
    } finally {
        db.close();
    }
}

async function localAccounts() {
    const db = new Storage().global;
    try {
        return await db.account.toCollection().primaryKeys();
    } finally {
        db.close();
    }
}

async function notify(status) {
    // Only summary counts and timestamps reach the popup and background page.
    await chrome.storage.local.set({folderBackupStatus: status}).catch(() => {});
    return status;
}

export function withLibraryLock(action) {
    return navigator.locks.request(LIBRARY_LOCK, {ifAvailable: true}, async lock => {
        if (!lock) throw new ArchiveError('busy');
        if (globalThis.indexedDB) await Storage.recoverInterruptedRestore();
        return action();
    });
}

// A later backup of the same user is a new local library. Never reuse the
// previous folder's write access or its chunks just because the ID matches.
// Called under LIBRARY_LOCK before deletion, and deliberately fails closed.
export async function protectFolderBeforeDeletion() {
    const link = await connection();
    if (!['write', 'merging'].includes(link?.mode)) return;
    if (link.revision || link.next) await connection({...link, mode: 'restore'});
    else await connection(null);
}

async function run(action, locked = false, reportError = true) {
    try {
        return locked ? await action() : await withLibraryLock(action);
    } catch (error) {
        if (error instanceof ArchiveError && error.state === 'busy') return {state: 'busy'};
        let state = 'error';
        if (error instanceof ArchiveError) state = error.state;
        else if (['NotAllowedError', 'SecurityError'].includes(error?.name)) state = 'permission';
        else if (['NotFoundError', 'TypeMismatchError'].includes(error?.name)) state = 'invalid';
        return reportError ? notify({state}) : {state};
    }
}

async function zipInfo(folder) {
    const file = await (await findFile(folder, LEGACY))?.getFile();
    if (!file) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
        return {bytes, revision: await digest(bytes), details: {savedAt: file.lastModified, ...inspectBackupZip(bytes)}};
    } catch {
        throw new ArchiveError();
    }
}

async function inspect(link, ids, verify = false) {
    if (await link.folder.queryPermission(ACCESS) !== 'granted') throw new ArchiveError('permission');
    const index = await readIndex(link.folder);
    if (index) {
        if (link.revision !== index.revision && link.next !== index.revision) throw new ArchiveError('conflict');
        if (verify) await verifyArchive(link.folder, index);
        if (!ids.length) return {state: 'restore', index};
        if (link.mode !== 'write' || index.databases.slice(1).some(db => !ids.includes(db.userId))) {
            throw new ArchiveError('conflict');
        }
        const pending = link.pending || link.next || ids.length !== index.databases.length - 1 ||
            (verify && !await matchesLibrary(index, ids));
        return {state: pending ? 'pending' : 'current', index};
    }
    if (link.mode === 'zip') {
        if (ids.length) throw new ArchiveError('conflict');
        const zip = await zipInfo(link.folder);
        if (!zip || zip.revision !== link.revision) throw new ArchiveError();
        return {state: 'zip', zip};
    }
    if (link.revision) throw new ArchiveError();
    return {state: ids.length ? 'pending' : 'ready'};
}

function report(result, ids) {
    const details = result.index ? summary(result.index) : result.zip?.details;
    return notify({state: result.state, hasData: ids.length > 0, ...details});
}

export function folderStatus({verify = false, locked = false} = {}) {
    return run(async () => {
        const link = await connection();
        const ids = await localAccounts();
        return report(link ? await inspect(link, ids, verify) : {state: 'off'}, ids);
    }, locked);
}

async function publish(link, ids, index, change) {
    if (!ids.length || link.mode !== 'write') throw new ArchiveError('conflict');
    link.pending = true;
    await connection(link);
    const result = await publishArchive(link.folder, index, ids, change, async next => {
        link.next = next;
        await connection(link);
    });
    await connection({folder: link.folder, mode: 'write', revision: result.index.revision});
    return notify({state: 'current', hasData: true, ...summary(result.index), written: result.written, reused: result.reused});
}

async function sync(change) {
    const link = await connection();
    const ids = await localAccounts();
    if (!link) return report({state: 'off'}, ids);
    const result = await inspect(link, ids);
    if (!['pending', 'current'].includes(result.state)) return report(result, ids);
    return publish(link, ids, result.index, change);
}

export function syncFolder() {
    return run(() => sync());
}

// Keep private rows and directory capabilities in this tab. The preview
// contains only immutable counts and is single-use, even across retries.
const previews = new WeakMap();

export function previewFolderMerge(candidate) {
    return run(async () => {
        const prior = await connection();
        const folder = candidate || prior?.folder;
        if (!folder) return {state: 'off'};
        if (!candidate && !['write', 'merging'].includes(prior.mode)) return {state: 'reselect'};
        if (await folder.queryPermission(ACCESS) !== 'granted') return {state: 'permission'};
        const index = await readIndex(folder);
        if (!index) return {state: 'invalid'};
        const ids = await localAccounts();
        const {counts, changes, revision} = await planMerge(folder, index, ids);
        Object.freeze(counts.marks);
        const preview = Object.freeze(counts);
        previews.set(preview, {prior, folder, index, ids, changes, revision});
        return {state: 'preview', preview};
    }, false, !candidate);
}

async function sameConnection(prior) {
    const current = await connection();
    if (!prior || !current) return prior === current;
    return ['mode', 'revision', 'next', 'pending'].every(key => prior[key] === current[key]) &&
        current.folder.isSameEntry(prior.folder);
}

export function mergeFolder(preview) {
    return run(async () => {
        const plan = previews.get(preview);
        if (!plan) return {state: 'stale'};
        previews.delete(preview);
        const {prior, folder, index, ids, changes} = plan;
        if (!await sameConnection(prior)) return {state: 'stale'};
        if (await folder.queryPermission(ACCESS) !== 'granted') return {state: 'permission'};
        const current = await localAccounts();
        if (current.length !== ids.length || current.some((id, i) => id !== ids[i]) ||
            (await readIndex(folder))?.revision !== index.revision) return {state: 'stale'};
        await verifyArchive(folder, index);
        if (!await matchesLibrary(plan, ids) ||
            (await readIndex(folder))?.revision !== index.revision) return {state: 'stale'};

        // Suspend automatic writes before the first local transaction. A
        // stopped tab must never flush a partial merge to either destination.
        if (changes.size) {
            await connection({folder, mode: 'merging', revision: index.revision});
            try {
                await applyMerge(changes);
            } catch {
                return notify({state: 'interrupted', hasData: true});
            }
        }
        try {
            const result = await publish({folder, mode: 'write', revision: index.revision}, ids, index);
            return {...result, merged: true};
        } catch {
            return notify({state: 'mergePending', merged: true, hasData: true});
        }
    }, false, false);
}

export function connectFolder(folder) {
    return run(async () => {
        if (await folder.queryPermission(ACCESS) !== 'granted') throw new ArchiveError('permission');
        const prior = await connection();
        if (prior && await folder.isSameEntry(prior.folder)) return sync();
        const ids = await localAccounts();
        const index = await readIndex(folder);
        const zip = index ? null : await zipInfo(folder);
        if (index || zip) {
            if (ids.length) {
                // This candidate has not replaced the active connection.
                // Its state belongs only in the panel that chose it.
                if (!index) return {state: 'zipOnly'};
                if (!await matchesLibrary(index, ids)) return {state: 'conflict'};
                await verifyArchive(folder, index);
                await connection({folder, mode: 'write', revision: index.revision});
                return report({state: 'current', index}, ids);
            }
            if (index) await verifyArchive(folder, index);
            const state = index ? 'restore' : 'zip';
            await connection({folder, mode: state, revision: (index || zip).revision});
            return report({state, index, zip}, ids);
        }
        const link = {folder, mode: 'write'};
        await connection(link);
        return ids.length ? publish(link, ids, null) : report({state: 'ready'}, ids);
    });
}

export function authorizeFolder() {
    return run(async () => {
        const link = await connection();
        if (!link) throw new ArchiveError('off');
        // Only invoked by the explicit permission button.
        if (await link.folder.requestPermission(ACCESS) !== 'granted') throw new ArchiveError('permission');
        return sync();
    });
}

export function disconnectFolder() {
    return run(async () => {
        await connection(null);
        return report({state: 'off'}, await localAccounts());
    });
}

export function restoreFolder() {
    return run(async () => {
        const link = await connection();
        const ids = await localAccounts();
        if (!link) return report({state: 'off'}, ids);
        if (ids.length) throw new ArchiveError('conflict');
        // Re-read and check the exact revision shown at confirmation. During
        // import every part is verified again before its records are used.
        const {state, index, zip} = await inspect(link, ids, true);
        if (state === 'restore') {
            await restoreArchive(link.folder, index);
            await connection({folder: link.folder, mode: 'write', revision: index.revision});
            return notify({state: 'current', hasData: true, ...summary(index)});
        }
        if (state === 'zip') {
            await new Storage().restoreBackupZip(zip.bytes);
            return publish({folder: link.folder, mode: 'write'}, await localAccounts(), null);
        }
        throw new ArchiveError('invalid');
    });
}

// Called while the service holds LIBRARY_LOCK. Mark the copy stale BEFORE a
// task changes any records. If its tab closes, the next save scans all tables.
export async function beginLibraryChange() {
    if (!globalThis.indexedDB) return false;
    let incremental = false;
    await run(async () => {
        const link = await connection();
        if (link?.mode === 'write') {
            incremental = !!link.revision && !link.pending && !link.next;
            await connection({...link, pending: true});
            await notify({state: 'pending', hasData: true});
        } else {
            await notify({state: link ? 'conflict' : 'off', hasData: true});
        }
    }, true);
    return incremental;
}

// A complete scan is the fallback for manual imports, unknown tasks and any
// interrupted run. Routine jobs only scan the tables that task can modify.
const affectedTables = {
    interest: ['interest'], review: ['review'], status: ['status'], note: ['note'],
    following: ['following'], follower: ['follower'], blacklist: ['blacklist'],
    annotation: ['annotation'], photo: ['album', 'photo'], doumail: ['doumail', 'doumailContact'],
    board: ['board'], doulist: ['doulist', 'doulistItem'], files: ['files']
};

export function libraryChanged(userId, task) {
    if (!globalThis.indexedDB) return Promise.resolve({state: 'off'});
    const tables = affectedTables[task];
    const change = userId && tables ? {userId, tables: new Set([...tables, 'version'])} : null;
    return run(() => sync(change), true);
}
