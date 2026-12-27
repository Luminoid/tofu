// Only the disposable browser fixture can run this. The earlier account
// remains untouched while a second synthetic account diverges across copies.
import Storage from '/storage.js';
import {serializeInterests} from '/interests.js';
import {publishArchive, readIndex, verifyArchive} from '/services/FolderArchive.js';
import {beginLibraryChange, connectFolder, disconnectFolder, folderStatus, libraryChanged, mergeFolder, previewFolderMerge,
    syncFolder, withLibraryLock} from '/services/FolderBackup.js';

const account = 70000101;
const ids = [42, account];
const panel = id => document.getElementById('folder-' + id);
const revision = async folder => (await readIndex(folder)).revision;

function check(ok, reason) {
    if (!ok) throw new Error(reason);
}

function mark(id, subject, label, updated, removed = false) {
    return {
        id, subject, type: 'movie', status: 'done', version: 7,
        ...(removed ? {removedBySource: true} : {}),
        interest: {
            id: String(id), status: 'done', is_private: true,
            subject: {id: String(subject), title: 'merge-private-title-' + subject},
            comment: 'merge-private-' + label, create_time: '2020-06-01 12:00:00',
            ...(updated ? {update_time: updated} : {})
        }
    };
}

const chromeRows = [
    mark(301, 111, 'old', '2021-01-01 09:00:00'),
    mark(302, 112, 'chrome'),
    mark(303, 113, 'local-removed', null, true),
    mark(304, 114, 'shared')
];
const folderRows = [
    mark(401, 111, 'new', '2025-01-01 09:00:00'),
    mark(402, 112, 'folder'),
    mark(405, 115, 'folder-removed', null, true),
    mark(304, 114, 'shared')
];

async function seed(db, rows, id) {
    await db.interest.clear();
    await db.interest.bulkAdd(rows);
    await db.status.clear();
    await db.status.add({id, version: 7, status: {id: String(id), author: {id: String(account), name: 'Synthetic'},
        text: 'merge-private-post-' + id, create_time: '2025-05-01 12:00:00'}});
}

async function noLeak(result) {
    const cache = await chrome.storage.local.get('folderBackupStatus');
    const status = panel('backup').textContent + JSON.stringify([result, cache]);
    check(!/merge-private-|70000101/.test(status), 'Merge exposed private content, an account ID or the folder name');
}

async function click(id) {
    const button = panel(id);
    check(button && !button.disabled && !button.closest('[hidden]'), 'Unavailable folder control ' + id);
    button.click();
    for (let i = 0; i < 400; ++i) {
        if (!panel('backup').hasAttribute('aria-busy')) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Folder operation timed out: ' + id);
}

async function choose(folder) {
    const picker = window.showDirectoryPicker;
    try {
        window.showDirectoryPicker = async () => folder;
        await click('connect');
    } finally {
        window.showDirectoryPicker = picker;
    }
}

function counts(key) {
    const row = panel('merge-counts').querySelector('[data-count="' + key + '"]');
    return [...row.querySelectorAll('td')].map(td => {
        check(/^\d[\d,]*$/.test(td.textContent), 'Missing merge count for ' + key);
        return Number(td.textContent.replaceAll(',', ''));
    });
}

async function checkMerged(db, size) {
    const rows = await db.interest.toArray();
    const bySubject = new Map(rows.map(row => [row.subject, row]));
    check(rows.length === size && bySubject.size === size, 'Merge lost a mark or duplicated a subject');
    for (const [subject, winner, loser] of [[111, 'new', 'old'], [112, 'chrome', 'folder']]) {
        const row = bySubject.get(subject);
        check(row?.interest.comment === 'merge-private-' + winner && row.version === 0 && row.mergeHistory?.length === 1 &&
            row.mergeHistory[0].interest.comment === 'merge-private-' + loser, 'Conflict lost a version or repeated history');
    }
    check(bySubject.get(113)?.removedBySource && bySubject.get(115)?.removedBySource &&
        bySubject.get(115).version === 0 && bySubject.get(114)?.interest.comment === 'merge-private-shared',
        'Lost a historical mark or assigned a current version to a recovered record');
    const exported = JSON.parse(serializeInterests(rows));
    check(exported.filter(row => row.removedBySource).length === 2 &&
        !JSON.stringify(exported).includes('merge-private-old'), 'JSON export lost removal flags or included merge history');
    check(await db.status.get(501) && await db.status.get(502), 'Merge dropped an unrelated broadcast');
}

async function linkedConflict(db, folder) {
    await seed(db, chromeRows, 501);
    check((await connectFolder(folder)).state === 'current', 'Initial merge folder failed');
    // Simulate an independent backup writer updating the connected folder.
    await seed(db, folderRows, 502);
    await publishArchive(folder, await readIndex(folder), ids, null, async () => {});
    await seed(db, chromeRows, 501);
    const before = await revision(folder);
    await click('refresh');
    await click('merge');
    check(!panel('merge-preview').hidden && panel('merge-effect').textContent.includes('当前连接'),
        'No preview for the linked conflict');
    const expected = {existing: 5, added: 1, conflicts: 2, updated: 1, deleted: 0, total: 6, removedBySource: 2};
    for (const [key, value] of Object.entries(expected)) {
        check(counts(key)[1] === value, 'Incorrect mark count for ' + key + ': ' + counts(key)[1]);
    }
    check(counts('deleted')[0] === 0 && counts('added')[0] === 2 &&
        counts('total')[0] === counts('existing')[0] + 2, 'Whole-library totals do not match the union');
    await noLeak();
    await click('merge-cancel');
    check(panel('merge-preview').hidden && !panel('merge').hidden && (await folderStatus({verify: true})).state === 'conflict' &&
        await revision(folder) === before && await db.interest.count() === 4 && !await db.interest.get(405) &&
        (await db.interest.get(301)).interest.comment === 'merge-private-old', 'Preview or cancellation changed a copy');
    await click('merge');
    await click('merge-confirm');
    check(panel('merge-preview').hidden && panel('status').textContent.includes('合并') &&
        panel('status').textContent.includes('最新') && document.getElementById('backup-warning').hidden,
        'The panel did not confirm a successful merge');
    await noLeak();
    await checkMerged(db, 5);
    check(await revision(folder) !== before && (await folderStatus({verify: true})).state === 'current',
        'Linked merge did not publish the merged library');
    await disconnectFolder();
    check((await connectFolder(folder)).state === 'current', 'Could not reconnect after merge');
}

async function unlinkedConflict(db, folder, previous) {
    const oldRevision = await revision(previous);
    const extra = mark(406, 116, 'from-another-folder');
    const edit = mark(307, 117, 'edited-after-preview');
    await db.interest.add(extra);
    await publishArchive(folder, null, ids, null, async () => {});
    await db.interest.delete(extra.id);
    const {state, preview} = await previewFolderMerge(folder);
    check(state === 'preview' && preview.accounts === 2 && preview.marks.added === 1, 'No same-account candidate preview');
    await noLeak(preview);
    check(Object.isFrozen(preview) && Object.isFrozen(preview.marks) &&
        (await mergeFolder(structuredClone(preview))).state === 'stale', 'Copied preview could authorize a merge');
    check((await withLibraryLock(() => mergeFolder(preview))).state === 'busy', 'Concurrent merge was allowed');
    // Replace the index with a valid new revision, keeping Chrome unchanged.
    await db.interest.bulkAdd([extra, mark(408, 118, 'newer-folder')]);
    await publishArchive(folder, await readIndex(folder), ids, null, async () => {});
    await db.interest.bulkDelete([406, 408]);
    const before = await revision(folder);
    check((await mergeFolder(preview)).state === 'stale' && await revision(folder) === before &&
        !await db.interest.get(406), 'Confirmation trusted a replaced folder preview');

    await choose(folder);
    await click('merge');
    check(panel('merge-effect').textContent.includes('刚选择') && counts('added')[1] === 2, 'Wrong candidate folder');
    await click('merge-cancel');
    check((await folderStatus({verify: true})).state === 'current' && await revision(previous) === oldRevision,
        'Cancelling a candidate switched the active folder');
    await choose(folder);
    await click('merge');
    await db.interest.add(edit);
    await click('merge-confirm');
    check(panel('merge-preview').hidden && !panel('merge').hidden && await db.interest.get(edit.id) &&
        !await db.interest.get(406) && await revision(folder) === before, 'Stale local preview was committed');
    await click('merge');
    check(counts('added')[1] === 2, 'Stale preview retry lost the chosen folder');

    const proto = FileSystemFileHandle.prototype;
    const original = proto.createWritable;
    try {
        proto.createWritable = function (...args) {
            if (this.name === 'tofu-backup.json') throw new DOMException('merge-private-io', 'QuotaExceededError');
            return original.apply(this, args);
        };
        await click('merge-confirm');
    } finally {
        proto.createWritable = original;
    }
    check(!panel('sync').hidden && panel('status').textContent.includes('已合并到本机') &&
        !document.getElementById('backup-warning').hidden && await revision(folder) === before,
        'A failed index write was reported as saved or destroyed the old copy');
    await noLeak();
    await verifyArchive(folder, await readIndex(folder));
    await checkMerged(db, 8);
    await click('sync');
    check((await folderStatus({verify: true})).state === 'current' && await revision(folder) !== before &&
        await revision(previous) === oldRevision, 'Retry published to the wrong folder or lost local edits');
    await checkMerged(db, 8);
}

async function interruptedMerge(db, target, previous) {
    const original = await revision(previous);
    await db.interest.add(mark(409, 119, 'interruption'));
    await db.status.add({id: 503, status: {id: '503', text: 'a separate record'}});
    await publishArchive(target, null, ids, null, async () => {});
    const index = await readIndex(target);
    await db.interest.delete(409);
    await db.status.delete(503);
    const {preview} = await previewFolderMerge(target);
    const data = await target.getDirectoryHandle('tofu-data');
    const file = await data.getFileHandle(index.databases[2].tables.interest[0].hash + '.json');
    const bytes = await (await file.getFile()).arrayBuffer();
    async function write(value) {
        const writer = await file.createWritable();
        await writer.write(value);
        await writer.close();
    }
    await write('[]');
    check((await mergeFolder(preview)).state === 'invalid' && !await db.interest.get(409),
        'Changed folder bytes were trusted after preview');
    await write(bytes);
    check((await mergeFolder(preview)).state === 'stale', 'Preview was reusable');
    const stale = await previewFolderMerge(target);
    await disconnectFolder();
    check((await mergeFolder(stale.preview)).state === 'stale', 'A disconnected destination could be replaced');
    await connectFolder(previous);
    await choose(target);
    await click('merge');
    // Fail during the second insert. The first must roll back too.
    const proto = IDBObjectStore.prototype;
    const add = proto.add;
    let inserts = 0;
    try {
        proto.add = function (...args) {
            if (['status', 'interest'].includes(this.name) && ++inserts === 2) {
                throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
            }
            return add.apply(this, args);
        };
        await click('merge-confirm');
    } finally {
        proto.add = add;
    }
    check(inserts === 2 && panel('status').textContent.includes('中断') && !panel('merge').hidden &&
        !await db.interest.get(409) && !await db.status.get(503), 'Failed transaction was not rolled back');
    check((await syncFolder()).state === 'conflict' && await revision(target) === index.revision &&
        await revision(previous) === original, 'Interrupted merge allowed an automatic save');
    await click('merge');
    await click('merge-confirm');
    check((await folderStatus({verify: true})).state === 'current' && await db.interest.get(409) &&
        await db.status.get(503) && await revision(previous) === original, 'Interrupted merge could not resume');
}

async function relatedRecords(db, folder) {
    const system = {id: 0, contact: {id: 0}, url: 'https://www.douban.com/doumail/system/'};
    const first = 2 ** 52;
    await db.doumailContact.add(system);
    await db.doumail.add({id: first, contact: 0, systemId: 23, content: 'folder notification', datetime: '08:00'});
    await db.album.add({id: 51, version: 7, album: {title: 'Album'}});
    await db.photo.add({id: 91, version: 7, album: 51, photo: {title: 'Photo'}});
    await db.following.add({version: 7, user: {id: '20'}});
    await db.table('version').put({table: 'following', version: 7});
    await publishArchive(folder, null, ids, null, async () => {});
    await db.doumail.put({id: first, contact: 0, systemId: 32, content: 'local notification', datetime: '08:00'});
    await db.photo.clear();
    await db.album.clear();
    await db.following.clear();
    await db.following.add({version: 7, user: {id: '21'}});
    const {preview} = await previewFolderMerge(folder);
    check(preview?.added === 4 && preview.marks.added === 0, 'Missing related records in preview');
    check((await mergeFolder(preview)).merged, 'Related records did not merge');
    check((await db.doumail.get(first)).systemId === 32 && (await db.doumail.get(first + 1)).systemId === 23,
        'Independent system message IDs collided');
    check((await db.album.get(51)).version === 0 && (await db.photo.get(91)).album === 51,
        'Album and photo were not recovered together');
    check(await db.following.count() === 2 && await db.following.where({version: 7}).count() === 1,
        'Foreign contacts were dropped or marked as current');
    // The next automatic save should pick up an unrelated browser change.
    const prior = await revision(folder);
    const saved = await withLibraryLock(async () => {
        check(await beginLibraryChange(), 'The merge left an incomplete snapshot');
        await db.status.add({id: 504, status: {id: '504', text: 'subsequent post'}});
        return libraryChanged(account, 'status');
    });
    check(saved.state === 'current' && await revision(folder) !== prior && (await folderStatus({verify: true})).state === 'current',
        'The selected folder was not writable after a successful merge');
}

export async function checkMerge() {
    check(location.hostname === '127.0.0.1' && sessionStorage.getItem('scheduledSnapshot'),
        'Merge tests require the isolated browser fixture');
    const root = await navigator.storage.getDirectory();
    const directory = name => root.getDirectoryHandle('merge-private-' + name, {create: true});
    const other = await directory('other');
    const linked = await directory('linked');
    const candidate = await directory('candidate');
    const storage = new Storage(account);
    const original = new Storage(42).local;
    let created = false;
    try {
        check(await storage.global.account.count() === 1 && await original.interest.count() === 1 &&
            !await storage.global.account.get(account) && !(await indexedDB.databases()).some(db => db.name === storage.local.name),
            'Unexpected test account state');
        const untouched = JSON.stringify(await original.interest.get(23));
        check((await connectFolder(other)).state === 'current', 'Unable to prepare mismatched account list');
        const before = await revision(other);
        await disconnectFolder();
        await storage.global.account.add({userId: account, username: 'Synthetic', userSymbol: 'merge-private-user',
            userInfo: {id: String(account), name: 'Synthetic', uid: 'merge-private-user'}, updated: Date.now()});
        created = true;
        await seed(storage.local, chromeRows, 501);
        check((await previewFolderMerge(other)).state === 'mismatch', 'Merge accepted a different set of accounts');
        await choose(other);
        await click('merge');
        check(panel('merge-preview').hidden && panel('status').textContent.includes('账号') &&
            await revision(other) === before && (await folderStatus()).state === 'off', 'Account mismatch was actionable');
        await linkedConflict(storage.local, linked);
        await unlinkedConflict(storage.local, candidate, linked);
        await interruptedMerge(storage.local, await directory('interrupted'), candidate);
        await relatedRecords(storage.local, await directory('related'));
        check(JSON.stringify(await original.interest.get(23)) === untouched, 'An unrelated account changed');
    } finally {
        original.close();
        storage.local.close();
        await disconnectFolder();
        if (created) await storage.drop(account);
        storage.global.close();
    }
}
