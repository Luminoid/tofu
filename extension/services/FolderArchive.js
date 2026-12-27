import Storage, {migrationOnly, withoutCredentials} from '../storage.js';

const INDEX = 'tofu-backup.json';
const DATA = 'tofu-data';
const FORMAT = 'tofu-folder-v1';
const PAGE = 256;
const HASH = /^[a-f0-9]{64}$/;
const utf8 = new TextEncoder();

export class ArchiveError extends Error {
    constructor(state = 'invalid') {
        super(state);
        this.state = state;
    }
}

function check(condition) {
    if (!condition) throw new ArchiveError();
}

export async function digest(bytes) {
    const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(sum, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function findFile(folder, name) {
    try {
        return await folder.getFileHandle(name);
    } catch (error) {
        if (error.name === 'NotFoundError') return null;
        throw error;
    }
}

async function replace(file, bytes, beforeWrite) {
    // Closing commits the temporary file. An interrupted writer leaves the
    // previous contents intact. Don't let a second writer race publication.
    const stream = await file.createWritable({mode: 'exclusive'});
    try {
        if (beforeWrite) await beforeWrite();
        await stream.write(bytes);
        await stream.close();
    } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
    }
}

function parse(text) {
    try {
        return JSON.parse(text);
    } catch {
        throw new ArchiveError();
    }
}

function* chunks(databases) {
    for (const db of databases) {
        for (const parts of Object.values(db.tables)) yield* parts;
    }
}

export function summary(index) {
    let records = 0;
    for (const part of chunks(index.databases)) records += part.count;
    return {accounts: index.databases.length - 1, savedAt: index.savedAt, records};
}

async function revision(databases) {
    return digest(utf8.encode(JSON.stringify(databases)));
}

export async function readIndex(folder) {
    const handle = await findFile(folder, INDEX);
    if (!handle) return null;
    const index = parse(await (await handle.getFile()).text());
    check(index?.format === FORMAT && Number.isSafeInteger(index.savedAt) && index.savedAt > 0 &&
        Array.isArray(index.databases) && index.databases.length >= 2);
    check(index.revision === await revision(index.databases));
    let last = 0;
    for (const [position, db] of index.databases.entries()) {
        const id = db?.userId;
        check(position === 0 ? id === null : Number.isSafeInteger(id) && id > last);
        last = id || 0;
        const storage = new Storage(id);
        const tables = (id === null ? storage.global : storage.local).tables;
        check(db.tables && Object.keys(db.tables).length === tables.length);
        for (const {name} of tables) {
            check(Object.hasOwn(db.tables, name) && Array.isArray(db.tables[name]));
            for (const part of db.tables[name]) {
                check(typeof part?.hash === 'string' && HASH.test(part.hash) &&
                    Number.isSafeInteger(part.count) && part.count > 0 && part.count <= PAGE);
            }
        }
    }
    return index;
}

async function readPart(data, part) {
    const handle = await findFile(data, part.hash + '.json');
    check(handle);
    const bytes = await (await handle.getFile()).arrayBuffer();
    check(await digest(bytes) === part.hash);
    const rows = parse(new TextDecoder().decode(bytes));
    check(Array.isArray(rows) && rows.length === part.count);
    return rows;
}

// Validate the bytes before exposing any rows. Merge previews can then
// compare one page at a time without copying the entire archive into memory.
export async function* archivePages(folder, parts) {
    const data = await dataDirectory(folder);
    for (const part of parts) yield await readPart(data, part);
}

async function dataDirectory(folder) {
    try {
        return await folder.getDirectoryHandle(DATA);
    } catch (error) {
        if (error.name === 'NotFoundError') throw new ArchiveError();
        throw error;
    }
}

export async function verifyArchive(folder, index) {
    const data = await dataDirectory(folder);
    for (const part of chunks(index.databases)) await readPart(data, part);
}

export async function restoreArchive(folder, index) {
    const data = await dataDirectory(folder);
    const tables = new Map(index.databases.map(db => [db.userId, db.tables]));
    const accounts = index.databases.slice(1).map(db => db.userId);
    await new Storage().restoreSnapshot(accounts, async function* (userId, table) {
        for (const part of tables.get(userId)[table]) yield await readPart(data, part);
    });
}

async function storePart(data, rows, stats) {
    const bytes = utf8.encode(JSON.stringify(rows, withoutCredentials));
    const hash = await digest(bytes);
    if (!data) return {hash, count: rows.length};
    const name = hash + '.json';
    const existing = await findFile(data, name);
    if (existing && (await existing.getFile()).size) {
        const file = await existing.getFile();
        check(file.size === bytes.length && await digest(await file.arrayBuffer()) === hash);
        stats.reused++;
    } else {
        const handle = await data.getFileHandle(name, {create: true});
        await replace(handle, bytes);
        check(await digest(await (await handle.getFile()).arrayBuffer()) === hash);
        stats.written++;
    }
    return {hash, count: rows.length};
}

async function snapshotTable(data, table, stats) {
    const parts = [];
    const keyPath = table.schema.primKey.keyPath;
    let key;
    // Seek from the previous primary key. Never build a whole account or
    // keep a database transaction open across a filesystem operation.
    while (true) {
        const query = key === undefined ? table.toCollection() : table.where(':id').above(key);
        const rows = await query.limit(PAGE).toArray();
        if (rows.length) parts.push(await storePart(data, rows, stats));
        if (rows.length < PAGE) break;
        key = rows.at(-1)[keyPath];
        check(key !== undefined);
    }
    return parts;
}

async function snapshotDB(data, db, userId, prior, changed, stats) {
    const tables = {};
    try {
        await db.open();
        for (const table of db.tables) {
            const previous = prior?.tables[table.name];
            if (previous && changed && !changed.has(table.name)) {
                tables[table.name] = previous;
                stats.reused += previous.length;
            } else {
                tables[table.name] = await snapshotTable(data, table, stats);
            }
        }
        return {userId, tables};
    } finally {
        db.close();
    }
}

async function snapshot(data, previous, accountIds, change, stats) {
    const prior = new Map(previous?.databases.map(db => [db.userId, db]));
    const databases = [await snapshotDB(data, new Storage().global, null, null, null, stats)];
    const available = new Set((await indexedDB.databases()).map(db => db.name));
    for (const id of accountIds) {
        const changed = change && (change.userId === id ? change.tables : new Set());
        const db = new Storage(id).local;
        // Opening an absent Dexie database would create a blank replacement.
        if (!available.has(db.name)) {
            // Older migrations registered a profile without creating a
            // destination database. Only that known case has empty tables.
            const history = new Storage().global;
            try {
                const jobs = await history.job.where('userId').anyOf([id, String(id)]).toArray();
                if (!migrationOnly(jobs, id)) throw new ArchiveError('conflict');
            } finally {
                history.close();
            }
            databases.push({userId: id, tables: Object.fromEntries(db.tables.map(table => [table.name, []]))});
            continue;
        }
        databases.push(await snapshotDB(data, db, id, prior.get(id), changed, stats));
    }
    return databases;
}

// An update check must never change the copy it is inspecting. Compare the
// whole local library too, in case a previous tab was interrupted mid-save.
export async function librarySnapshot(accountIds) {
    const databases = await snapshot(null, null, accountIds);
    return {databases, revision: await revision(databases)};
}

export async function matchesLibrary(index, accountIds) {
    return index.revision === (await librarySnapshot(accountIds)).revision;
}

export async function publishArchive(folder, previous, accountIds, change, prepare) {
    const data = await folder.getDirectoryHandle(DATA, {create: true});
    const stats = {written: 0, reused: 0};
    const databases = await snapshot(data, previous, accountIds, change, stats);
    const index = {format: FORMAT, savedAt: Date.now(), revision: await revision(databases), databases};
    if (index.revision === previous?.revision) {
        if ((await readIndex(folder))?.revision !== previous.revision) throw new ArchiveError('conflict');
        return {index: previous, ...stats};
    }

    // Only the index changes in place. Remember the intended revision first,
    // so a browser exit after close but before the IDB update is recoverable.
    await prepare(index.revision);
    const handle = await folder.getFileHandle(INDEX, {create: true});
    await replace(handle, utf8.encode(JSON.stringify(index)), async () => {
        const file = await handle.getFile();
        const current = file.size ? await readIndex(folder) : null;
        if (current?.revision !== previous?.revision) throw new ArchiveError('conflict');
    });
    check((await readIndex(folder))?.revision === index.revision);

    // Remove only verified parts referenced by our previous generation.
    // Unrelated files and older ZIP exports are never touched.
    if (previous) {
        const used = new Set(Array.from(chunks(databases), part => part.hash));
        for (const part of chunks(previous.databases)) {
            if (used.has(part.hash)) continue;
            try {
                await readPart(data, part);
                await data.removeEntry(part.hash + '.json');
            } catch {
                // Cleanup must not invalidate a successfully published backup.
            }
        }
    }
    return {index, ...stats};
}
