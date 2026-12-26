// Exercise real directory handles, IndexedDB and file writes on the temporary
// browser profile's origin-private file system. Never open a desktop picker.
import Dexie from '/vendor/dexie.js';
import Storage, {inspectBackupZip} from '/storage.js';
import {strFromU8, strToU8, unzipSync, zipSync} from '/vendor/fflate.js';
import {
    folderStatus, connectFolder, syncFolder, restoreFolder, disconnectFolder
} from '/services/FolderBackup.js';

function check(ok, reason) {
    if (!ok) throw new Error(reason);
}

async function library(action) {
    const storage = new Storage(42);
    try {
        return await action(storage);
    } finally {
        storage.global.close();
        storage.local.close();
    }
}

async function edit(comment) {
    await library(async ({local}) => {
        const row = await local.interest.get(23);
        row.interest.comment = comment;
        await local.interest.put(row);
    });
}

async function checkLibrary(comment, accounts = 1) {
    await library(async ({global, local}) => {
        check(await global.account.count() === accounts && await global.account.get(42), 'Account missing after folder operation');
        check(await global.job.count() > 0, 'Missing job history');
        check(await local.interest.count() === 513 && (await local.interest.get(23))?.interest.comment === comment,
            'Missing a chunk of interests or restored the wrong version');
        check(await local.doumail.count() === 2 && await local.doumailContact.count() === 1, 'Lost mail history');
        check(await local.blacklist.count() > 0 && await local.table('version').get('blacklist'), 'Lost blocklist version');
    });
}

async function checkEmpty() {
    await library(async ({global, local}) => {
        for (const table of [...global.tables, ...local.tables]) {
            check(await table.count() === 0, 'Restore changed a local table before validation and consent');
        }
    });
}

async function reinstall() {
    await disconnectFolder();
    check((await folderStatus()).state === 'off', 'Folder still connected after disconnect');
    await Dexie.delete('tofu[42]');
    await Dexie.delete('tofu');
}

async function write(folder, name, contents) {
    const handle = await folder.getFileHandle(name, {create: true});
    const writer = await handle.createWritable();
    await writer.write(contents);
    await writer.close();
}

async function read(folder, name) {
    const handle = await folder.getFileHandle(name);
    return (await handle.getFile()).text();
}

const panel = id => document.getElementById(id);

async function idle() {
    for (let i = 0; i < 400; i++) {
        if (!panel('folder-backup').hasAttribute('aria-busy')) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Backup panel never became idle');
}

async function choose(folder) {
    await idle();
    const picker = window.showDirectoryPicker;
    let mode;
    try {
        window.showDirectoryPicker = async options => {
            mode = options.mode;
            return folder;
        };
        check(!panel('folder-connect').hidden, 'Cannot choose a folder in the backup panel');
        panel('folder-connect').click();
        await idle();
        check(mode === 'readwrite', 'Picker did not request read and write access');
    } finally {
        window.showDirectoryPicker = picker;
    }
}

async function checkUpdateWarning() {
    await idle();
    const changed = new Promise(resolve => window.addEventListener('hashchange', resolve, {once: true}));
    panel('update-link').click();
    await changed;
    await idle();
    check(!panel('update').hidden && !panel('backup-warning').hidden &&
        panel('folder-status').textContent.includes('尚未连接'), 'Missing warning for unprotected data');
    const confirm = window.confirm;
    const reload = chrome.runtime.reload;
    let warning = '';
    let reloaded = false;
    try {
        window.confirm = message => { warning = message; return false; };
        chrome.runtime.reload = () => { reloaded = true; };
        panel('reload-extension').click();
        await idle();
        check(warning.includes('ZIP') && !reloaded, 'Reload ignored missing backups or cancellation');
    } finally {
        window.confirm = confirm;
        chrome.runtime.reload = reload;
    }
}

// Count actual file writes rather than relying on timestamp resolution.
async function checkIncremental(folder) {
    const proto = FileSystemFileHandle.prototype;
    const original = proto.createWritable;
    const chunks = [];
    proto.createWritable = function (...args) {
        if (/^[a-f0-9]{64}\.json$/.test(this.name)) chunks.push(this.name);
        return original.apply(this, args);
    };
    try {
        await choose(folder);
        check(panel('backup-warning').hidden && panel('folder-status').textContent.includes('最新'),
            'Panel did not confirm the saved backup');
        const first = await folderStatus({verify: true});
        check(first.state === 'current' && first.accounts === 1 && chunks.length > 1, 'Missing initial folder snapshot');
        const previous = new Set(chunks);
        chunks.length = 0;
        const unchanged = await syncFolder();
        check(unchanged.state === 'current' && chunks.length === 0, 'Unchanged records were rewritten');

        await edit('folder-edit');
        check((await folderStatus({verify: true})).state === 'pending', 'A changed database passed the update check');
        const changed = await syncFolder();
        check(changed.state === 'current' && changed.written === 1 && changed.reused > 0 &&
            chunks.length === 1 && !previous.has(chunks[0]), 'A small edit rewrote unrelated data');
        return chunks[0];
    } finally {
        proto.createWritable = original;
    }
}

async function checkInterruptedSave(folder) {
    const before = await read(folder, 'tofu-backup.json');
    const proto = FileSystemFileHandle.prototype;
    const original = proto.createWritable;
    try {
        proto.createWritable = function (...args) {
            if (this.name === 'tofu-backup.json') throw new DOMException('fixture-write-error', 'QuotaExceededError');
            return original.apply(this, args);
        };
        await edit('unpublished');
        check((await syncFolder()).state === 'error', 'Failed index write claimed success');
        check(await read(folder, 'tofu-backup.json') === before, 'An interrupted save replaced the previous index');
        check((await folderStatus({verify: true})).state === 'pending', 'Previous files were not retained for recovery');
    } finally {
        proto.createWritable = original;
    }
    check((await syncFolder()).state === 'current', 'Retry after disk failure did not commit');
    await edit('folder-edit');
    await syncFolder();
    await disconnectFolder();
    check((await connectFolder(folder)).state === 'current', 'Could not reconnect to an identical copy');
}

async function checkProtection(folder, manifest) {
    const proto = FileSystemHandle.prototype;
    const query = proto.queryPermission;
    const request = proto.requestPermission;
    let prompts = 0;
    try {
        proto.queryPermission = async () => 'denied';
        proto.requestPermission = async () => { prompts++; return 'denied'; };
        await edit('local-only');
        check((await syncFolder()).state === 'permission' && !prompts, 'Revoked folder permission was ignored or prompted automatically');
    } finally {
        proto.queryPermission = query;
        proto.requestPermission = request;
    }
    await disconnectFolder();
    check((await connectFolder(folder)).state === 'conflict', 'Failed to detect a local data conflict');
    await restoreFolder();
    await syncFolder();
    await checkLibrary('local-only');
    check(await read(folder, 'tofu-backup.json') === manifest, 'Conflict or permission loss overwrote the backup');
}

async function checkRecovery(folder, manifest, chunkName) {
    const data = await folder.getDirectoryHandle('tofu-data');
    const original = await read(data, chunkName);
    check(original.includes('folder-edit'), 'Expected the edited interest in the new chunk');
    await reinstall();
    check((await connectFolder(folder)).state === 'restore', 'A fresh profile failed to discover the folder snapshot');
    await syncFolder();
    await checkEmpty();
    check(await read(folder, 'tofu-backup.json') === manifest, 'An empty profile overwrote the folder snapshot');

    // A chunk can disappear or be edited after the initial discovery.
    await data.removeEntry(chunkName);
    const missing = await restoreFolder();
    check(missing.state === 'invalid', 'Accepted a missing chunk');
    await checkEmpty();
    await disconnectFolder();
    await write(data, chunkName, original);
    await connectFolder(folder);
    await write(data, chunkName, original.replace('folder-edit', 'folder-fake'));
    const changed = await restoreFolder();
    check(changed.state === 'invalid', 'Accepted a valid JSON chunk with altered contents');
    await checkEmpty();

    await disconnectFolder();
    await write(data, chunkName, original);
    await choose(folder);
    check(!panel('folder-restore').hidden && panel('folder-status').textContent.includes('发现已有备份'),
        'Panel did not offer to restore a valid snapshot');
    const confirm = window.confirm;
    let confirmations = 0;
    try {
        window.confirm = () => ++confirmations === 2;
        panel('folder-restore').click();
        await idle();
        await checkEmpty();
        panel('folder-restore').click();
        await idle();
        check(confirmations === 2 && panel('folder-restore').hidden && panel('backup-warning').hidden,
            'Missing confirmation or stale restore controls');
    } finally {
        window.confirm = confirm;
    }
    await checkLibrary('folder-edit');
}

async function expectRejected(action, reason) {
    let rejected = false;
    try {
        await action();
    } catch {
        rejected = true;
    }
    check(rejected, reason);
}

async function checkRestoreJournal(zip) {
    // Capture the actual journal format while an import is in progress.
    // Throw after a committed batch to check ordinary rollback first.
    let journal, marker;
    const partial = {id: 1, text: 'partial'};
    await expectRejected(() => new Storage().restoreSnapshot([42], async function* (id, table) {
        if (id === null && table === 'account') yield [{userId: 42}];
        if (id !== 42 || table !== 'status') return;
        yield [partial];
        await library(async ({global, local}) => {
            journal = await global.job.toCollection().first();
            marker = await local.table('version').toCollection().first();
        });
        throw new Error('Simulate an interrupted reader');
    }), 'Accepted a failed reader');
    check(marker?.token && journal?.token === marker.token, 'Restore records lack a matching journal');
    await checkEmpty();

    // Simulate the durable state after the process exits before the global
    // commit. A database without a matching marker must be left alone.
    await library(async ({global, local}) => {
        await global.job.add(journal);
        await local.status.add(partial);
    });
    await expectRejected(() => new Storage().restoreBackupZip(zip), 'Overwrote an unrelated database');
    await library(async ({global, local}) => {
        check((await local.status.get(1))?.text === 'partial', 'Lost an unowned local record');
        await global.job.add(journal);
        await local.table('version').add(marker);
    });
    await new Storage().restoreBackupZip(zip);
    await checkLibrary('Updated');
    // A process exit after publication must only remove staging markers.
    await library(async ({global, local}) => {
        check(!await local.status.get(1), 'Interrupted data survived the retry');
        await global.job.add(journal);
        await local.table('version').add(marker);
    });
    await Storage.recoverInterruptedRestore();
    await checkLibrary('Updated');
    await library(async ({global, local}) => {
        check(!await global.job.get(journal.id) && !await local.table('version').get(marker.table),
            'Published restore leaked a journal marker');
    });
}

async function checkLegacyZip(zip) {
    const files = unzipSync(zip);
    const index = JSON.parse(strFromU8(files['tofu.json']));
    index.account.push({userId: 43});
    index.job.push({id: 500000, userId: 43, tasks: ['migrate/interest']});
    const encode = () => zipSync({...files, 'tofu.json': strToU8(JSON.stringify(index))});
    const migrationZip = encode();
    const declared = JSON.parse(strFromU8(files['database.json']));
    declared.local.files.push('tofu[43]');
    const incomplete = zipSync({...files, 'database.json': strToU8(JSON.stringify(declared)),
        'tofu.json': strToU8(JSON.stringify(index))});
    await expectRejected(() => inspectBackupZip(incomplete), 'A declared missing file was treated as an empty migration');
    const unlisted = zipSync({...files, 'tofu[44].json': files['tofu[42].json']});
    await expectRejected(() => inspectBackupZip(unlisted), 'Unidentified account data was silently dropped');
    check(inspectBackupZip(migrationZip).accounts === 2, 'Could not inspect a legacy migration-only account');
    await new Storage().restoreBackupZip(migrationZip);
    await checkLibrary('Updated', 2);
    const repairedZip = await new Storage().dump();
    check(inspectBackupZip(repairedZip).accounts === 2 && unzipSync(repairedZip)['tofu[43].json'],
        'Re-exported ZIP has no database for a migration-only profile');
    const orphan = new Storage(44).local;
    try {
        await orphan.status.add({id: 1});
        await expectRejected(() => new Storage().dump(), 'The ZIP silently omitted an unregistered database');
    } finally {
        await orphan.delete();
    }

    await library(async storage => {
        check(await storage.drop(43), 'Unable to remove a restored account');
        check(!await storage.global.job.where('userId').equals(43).count(), 'Account deletion retained its job history');
        check(await storage.global.job.count() > 0, 'Account deletion removed unrelated job history');
        await storage.global.account.add({userId: 43});
        await storage.global.job.add({userId: 43, tasks: ['status']});
    });
    await expectRejected(() => new Storage().dump(), 'Generated an incomplete ZIP for a missing local DB');
    await library(async storage => {
        check(await storage.drop(43) && await storage.drop(42), 'Could not delete the last local account');
        check(await storage.global.job.count() === 0, 'Last account left jobs behind');
        await storage.global.job.add({userId: 43, tasks: ['status']});
    });
    // A real missing account is not an empty migration destination. A strict
    // restore refuses it. Manual import can report it and save the rest.
    index.job.at(-1).tasks = ['status'];
    const missing = encode();
    await expectRejected(() => new Storage().restoreBackupZip(missing), 'Strict restore discarded a missing account');
    const partial = await new Storage().restore(missing);
    check(partial.successes.length === 1 && partial.failures.length === 1 &&
        partial.failures[0].database === 'tofu[43]', 'A missing ZIP member was not reported');
    await checkLibrary('Updated');
    await library(async ({global}) => check(!await global.job.where('userId').equals(43).count(),
        'Recovery retained stale jobs from a deleted account'));
}

export async function checkFolder() {
    check(location.hostname === '127.0.0.1' && sessionStorage.getItem('scheduledSnapshot'), 'Folder checks require the isolated fixture');
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('fixture-folder', {create: true});
    const legacy = await root.getDirectoryHandle('fixture-legacy', {create: true});
    // Span multiple chunks in the same table as the edit, with a short final chunk.
    await library(({local}) => local.interest.bulkAdd(Array.from({length: 512}, (_, i) => ({
        id: 1000 + i, subject: 2000 + i, type: 'movie', status: 'done', version: 1,
        interest: {id: String(1000 + i), subject: {id: String(2000 + i), title: 'Fixture ' + i}, status: 'done'}
    }))));
    await checkLibrary('Updated');
    // The earlier pagination tests left standalone databases without global
    // accounts. A strict empty-library restore correctly refuses these.
    await Dexie.delete('tofu[98]');
    await Dexie.delete('tofu[99]');
    const zip = await new Storage().dump(() => {});
    await write(legacy, 'tofu-db-backup.zip', zip);
    await checkUpdateWarning();
    const newChunk = await checkIncremental(folder);
    await checkInterruptedSave(folder);
    const manifest = await read(folder, 'tofu-backup.json');
    await checkProtection(folder, manifest);
    await checkRecovery(folder, manifest, newChunk);

    await reinstall();
    check((await connectFolder(legacy)).state === 'zip', 'Legacy database ZIP not detected');
    await checkEmpty();
    check((await restoreFolder()).state === 'current', 'Legacy ZIP was not upgraded to a folder snapshot');
    check(await read(legacy, 'tofu-backup.json'), 'Missing folder manifest after legacy recovery');
    const original = await (await legacy.getFileHandle('tofu-db-backup.zip')).getFile();
    const bytes = new Uint8Array(await original.arrayBuffer());
    check(bytes.length === zip.length && bytes.every((byte, i) => byte === zip[i]), 'Recovery changed the original ZIP');
    await checkLibrary('Updated');
    await disconnectFolder();
    await reinstall();
    await checkRestoreJournal(zip);
    await reinstall();
    await checkLegacyZip(zip);
}
