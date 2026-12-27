import Storage, {validateRows, withoutCredentials} from '../storage.js';
import {subjectID} from '../interests.js';
import {keyOf, SYSTEM, SystemMessages} from '../tasks/systemMail.js';
import {archivePages, ArchiveError, librarySnapshot} from './FolderArchive.js';
import {mergeRecord} from './MergeRecords.js';

const contacts = new Set(['following', 'follower', 'blacklist']);
const parents = {photo: ['album', 'album'], doulistItem: ['doulist', 'doulist'], doumail: ['doumailContact', 'contact']};
const kinds = new Set(['movie', 'music', 'book', 'drama', 'game']);
const statuses = new Set(['done', 'doing', 'mark']);
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function check(condition, state = 'invalid') {
    if (!condition) throw new ArchiveError(state);
}

function emptyCounts() {
    return {existing: 0, added: 0, conflicts: 0, updated: 0, total: 0, removedBySource: 0};
}

function include(counts, change) {
    if (change.added) counts.added++;
    if (change.conflict) counts.conflicts++;
    if (change.updated) counts.updated++;
}

function validate(table, row) {
    if (row.mergeHistory != null) {
        check(Array.isArray(row.mergeHistory) && row.mergeHistory.every(item => object(item) && !item.mergeHistory));
    }
    if (row.history != null) check(object(row.history));
    if (row.version != null) check(Number.isSafeInteger(row.version) && row.version >= 0);
    if (table === 'interest') {
        const i = row.interest;
        check(kinds.has(row.type) && statuses.has(row.status) && object(i) && object(i.subject) &&
            Number.isSafeInteger(row.subject) && row.subject > 0 && Number(subjectID(i)) === row.subject &&
            (i.status == null || i.status === row.status) && (i.tags == null || Array.isArray(i.tags)) &&
            (row.removedBySource == null || typeof row.removedBySource === 'boolean'));
    } else if (contacts.has(table)) {
        check(object(row.user) && (row.user.id || row.user.uid));
    } else if (table === 'doumailContact') {
        check(object(row.contact) && (row.contact.id == null || +row.contact.id === row.id));
        if (row.id === 0) check(row.url?.replace(/^http:/, 'https:').replace(/\/?$/, '/') === SYSTEM);
    } else if (table === 'doumail') {
        check(Number.isSafeInteger(row.contact) && row.contact >= 0 && typeof row.content === 'string');
    } else if (table === 'board') {
        check(object(row.sender) && typeof row.message === 'string');
    } else if (table === 'doulistItem') {
        check(object(row.item));
    } else {
        check(object(row[table]));
    }
}

// A page is validated before any of its data participates in the plan.
// Both the hashes and the primary keys are checked, including across pages.
async function* pages(folder, tables, name) {
    let previous;
    for await (const page of archivePages(folder, tables[name])) {
        const rows = JSON.parse(JSON.stringify(page, withoutCredentials));
        try {
            validateRows(name, rows);
        } catch {
            throw new ArchiveError();
        }
        for (const row of rows) {
            const key = name === 'version' ? row.table : name === 'account' ? row.userId : row.id;
            check(previous === undefined || key > previous);
            previous = key;
        }
        yield rows;
    }
}

async function readVersions(folder, tables) {
    const versions = new Map();
    for await (const rows of pages(folder, tables, 'version')) {
        for (const row of rows) versions.set(row.table, row);
    }
    return versions;
}

function sameParts(local, remote) {
    return local.length === remote.length && local.every(({hash, count}, i) =>
        hash === remote[i].hash && count === remote[i].count);
}

// Uploaded file receipts, task IDs, sync cursors and account metadata belong
// to the browser. A backup must never confer a completed scan or permission
// to post to an account. Version zero makes a new table browsable offline.
function planTable(name, plan) {
    const writes = {put: [], add: [], replaceKeys: []};
    plan.set(name, writes);
    return writes;
}

async function planContacts(db, name, folder, source, versions, localVersion, plan, counts) {
    const remote = versions.get(name);
    const key = user => String(user.id || user.uid);
    const known = new Set();
    await db.table(name).each(row => known.add(key(row.user)));
    const writes = planTable(name, plan);
    const missing = new Map();
    for await (const rows of pages(folder, source, name)) {
        for (const row of rows) {
            validate(name, row);
            const identity = key(row.user);
            if (known.has(identity)) continue;
            const current = remote && !remote.pending && row.version === remote.version;
            // A contact can occur in many full snapshots. Retain missing
            // people even when they have since left the list. Only show a
            // completed snapshot if this browser has no list of its own.
            if (!current && missing.get(identity)?.version === 0) continue;
            const {id, version, ...copy} = row;
            if (current && !localVersion) copy.version = 0;
            missing.set(identity, copy);
        }
    }
    for (const row of missing.values()) writes.add.push(row);
    counts.added += missing.size;
    if (writes.add.some(row => row.version === 0)) plan.get('version').put.push({table: name, version: 0, pending: true});
}

async function planContent(db, name, folder, source, localVersions, plan, counts) {
    const table = db.table(name);
    const writes = planTable(name, plan);
    const marks = name === 'interest';
    const seen = new Set();
    const system = new SystemMessages();
    for await (const rows of pages(folder, source, name)) {
        for (const row of rows) {
            validate(name, row);
            if (marks) {
                check(!seen.has(row.subject));
                seen.add(row.subject);
            }
        }
        // System notification keys are generated on each device. Match
        // using the same identity as the mail reader, including repeats.
        if (name === 'doumail') {
            const notices = rows.filter(row => row.contact === 0);
            for (const row of notices) {
                row.key = keyOf(row);
                check(!seen.has(row.key));
                seen.add(row.key);
                if (row.systemId === undefined) row.systemId = row.id;
            }
            if (notices.length) await system.assignKeys(db, notices);
        }
        const byId = new Map((await table.where(':id').anyOf(rows.map(row => row.id))
            .toArray()).map(row => [row.id, row]));
        const bySubject = marks && new Map((await table.where('subject').anyOf(rows.map(row => row.subject))
            .toArray()).map(row => [row.subject, row]));
        for (const row of rows) {
            const current = byId.get(row.id);
            if (marks) check(!current || current.subject === row.subject);
            const existing = marks ? bySubject.get(row.subject) : current;
            const change = mergeRecord(name, existing, row);
            if (!change) continue;
            include(counts, change);
            if (marks) {
                include(counts.marks, change);
                if (change.row.removedBySource && !existing?.removedBySource) counts.marks.removedBySource++;
                // Replacing a site's action ID preserves the subject and
                // the prior action in history, inside one IDB transaction.
                if (existing && change.row.id !== existing.id) writes.replaceKeys.push(existing.id);
            }
            if (change.added) writes.add.push(change.row);
            else writes.put.push(change.row);
        }
    }
    if (writes.add.length && ['interest', 'note', 'review'].includes(name) && !localVersions.has(name)) {
        plan.get('version').put.push({table: name, version: 0, pending: true});
    }
}

async function checkParents(db, plan) {
    for (const [name, [parent, key]] of Object.entries(parents)) {
        const changes = plan.get(name);
        if (!changes) continue;
        const needed = new Set([...changes.put, ...changes.add].map(row => row[key]));
        for (const row of plan.get(parent)?.add || []) needed.delete(row.id);
        if (!needed.size) continue;
        check([...needed].every(id => Number.isSafeInteger(id) && id >= 0));
        check(await db.table(parent).where(':id').anyOf([...needed]).count() === needed.size);
    }
}

async function accountPlan(folder, incoming, local, counts) {
    const db = new Storage(incoming.userId).local;
    const plan = new Map();
    // A migration-only profile may legitimately have no local database.
    // Previewing it must not create one or populate it from another device.
    if (!(await indexedDB.databases()).some(info => info.name === db.name)) {
        check(Object.values(incoming.tables).every(parts => !parts.length), 'mismatch');
        return plan;
    }
    planTable('version', plan);
    try {
        await db.open();
        const source = incoming.tables;
        const versions = await readVersions(folder, source);
        const localVersions = new Map((await db.table('version').toArray()).map(row => [row.table, row]));
        await db.interest.each(row => { if (row.removedBySource) counts.marks.removedBySource++; });
        for (const table of db.tables) {
            const name = table.name;
            if (name === 'version') continue;
            const parts = local.tables[name];
            if (name !== 'files') {
                const existing = parts.reduce((total, part) => total + part.count, 0);
                counts.existing += existing;
                if (name === 'interest') counts.marks.existing += existing;
            }
            if (name === 'files' || sameParts(parts, source[name])) {
                // Same bytes as the local table still have to exist on disk.
                for await (const page of archivePages(folder, source[name])) check(page.length > 0);
            } else if (contacts.has(name)) {
                await planContacts(db, name, folder, source, versions, localVersions.get(name), plan, counts);
            } else {
                await planContent(db, name, folder, source, localVersions, plan, counts);
            }
        }
        await checkParents(db, plan);
        for (const [name, writes] of plan) {
            if (!writes.put.length && !writes.add.length) plan.delete(name);
        }
        return plan;
    } finally {
        db.close();
    }
}

export async function planMerge(folder, index, ids) {
    const [global, ...incoming] = index.databases;
    check(ids.length && ids.length === incoming.length &&
        incoming.every((db, i) => db.userId === ids[i]), 'mismatch');
    const accounts = [];
    for await (const rows of pages(folder, global.tables, 'account')) {
        for (const row of rows) {
            check(row.userInfo?.id == null || String(row.userInfo.id) === String(row.userId), 'mismatch');
            accounts.push(row.userId);
        }
    }
    check(ids.length === accounts.length && accounts.every((id, i) => id === ids[i]), 'mismatch');
    for await (const rows of pages(folder, global.tables, 'job')) {
        for (const job of rows) check(ids.includes(Number(job.userId)), 'mismatch');
    }
    const local = await librarySnapshot(ids);
    const counts = {...emptyCounts(), accounts: ids.length, marks: emptyCounts()};
    const changes = new Map();
    for (const [i, db] of incoming.entries()) {
        const plan = await accountPlan(folder, db, local.databases[i + 1], counts);
        if (plan.size) changes.set(db.userId, plan);
    }
    counts.removedBySource = counts.marks.removedBySource;
    for (const group of [counts, counts.marks]) group.total = group.existing + group.added;
    return {counts, changes, revision: local.revision};
}

export async function applyMerge(changes) {
    // No folder operations or network calls inside an IndexedDB transaction.
    // Each account's records, secondary indexes and history commit together.
    for (const [userId, plan] of changes) {
        const db = new Storage(userId).local;
        try {
            await db.open();
            await db.transaction('rw', [...plan.keys()].map(name => db.table(name)), async () => {
                for (const [name, {replaceKeys, put, add}] of plan) {
                    const table = db.table(name);
                    if (replaceKeys.length) await table.bulkDelete(replaceKeys);
                    for (let i = 0; i < put.length; i += 256) await table.bulkPut(put.slice(i, i + 256));
                    for (let i = 0; i < add.length; i += 256) await table.bulkAdd(add.slice(i, i + 256));
                }
            });
        } finally {
            db.close();
        }
    }
}
