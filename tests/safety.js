// These records and file handles live only in the disposable test profile.
import Service from '/service.js';
import Storage, {inspectBackupZip} from '/storage.js';
import InterestWatch from '/services/InterestWatch.js';
import {messageContent, mediaURL} from '/ui/BackupContent.js';
import {connectFolder, folderStatus, restoreFolder, syncFolder, disconnectFolder} from '/services/FolderBackup.js';

function check(value, message) {
    if (!value) throw new Error(message);
}

export async function checkSafety() {
    check(location.hostname === '127.0.0.1' && sessionStorage.getItem('scheduledSnapshot'), 'Requires the isolated fixture');
    const message = messageContent('<div>Test<br><img src="https://example.invalid/pixel"><iframe src="/"></iframe>' +
        '<a href="javascript:void(0)">Text</a></div>');
    check(!message.querySelector('img,iframe,script') && message.querySelectorAll('a').length === 1 &&
        message.textContent.includes('Text') && !mediaURL('https://external.invalid/avatar'), 'Saved mail loaded active content');
    const service = new Service();
    service.requestInterval = 0;
    const job = {id: 'watch-owner', owner: '42', state: 'completed', completed: ['interest'], tasks: ['interest']};
    const original = window.fetch;
    const picker = window.showSaveFilePicker;
    const confirmation = window.confirm;
    let differentOwner = false;
    let posts = 0;
    let allow = false;
    let writes = 0;
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('protected', {create: true});
    const manifest = async () => (await (await folder.getFileHandle('tofu-backup.json')).getFile()).text();
    const storage = new Storage(42);
    const count = await storage.local.interest.count();
    storage.local.close();
    try {
        window.fetch = async (resource, init) => {
            const u = new URL(resource, location.href);
            if (differentOwner && u.pathname === '/mine/') return {ok: true, status: 200, url: 'https://m.douban.com/people/43/'};
            if (differentOwner && u.pathname.endsWith('/user/43')) return Response.json({id: '43', name: 'Destination'});
            if (u.pathname === '/j/subject/41/interest') {
                check(init.redirect === 'error' && init.method === 'POST', 'Unprotected migration');
                posts++;
                return Response.json({error: 'private-server-rejection'}, {status: 400});
            }
            return original(resource, init);
        };
        const failWrite = async () => { writes++; throw new Error('Unexpected write'); };
        for (const switchJob of [true, false]) {
            await service.save(job);
            window.showSaveFilePicker = async () => {
                if (switchJob) await service.save({...job, id: 'changed'});
                else differentOwner = true;
                return {getFile: failWrite, createWritable: failWrite};
            };
            const watcher = new InterestWatch(service, () => {});
            await watcher.start(job);
            check(!watcher.active && !writes, 'Old private snapshot accessed after job or account changed');
        }

        await service.save(job);
        differentOwner = false;
        await storage.local.open();
        const versions = storage.local.table('version');
        const baseline = await versions.get('interest');
        await versions.delete('interest');
        await service.refreshRecent(job);
        const missing = await service.read();
        check(missing.state === 'failed' && missing.message.includes('完整备份') && !await versions.get('interest'),
            'An incremental check must require an existing full backup');
        await versions.put(baseline);
        storage.local.close();
        await service.save(job);
        check((await connectFolder(folder)).state === 'current', 'Failed to prepare a clean backup');
        const before = await manifest();
        check(await service.deleteBackup(42), 'Deletion did not finish');
        check(!await service.read(), 'Previous job survived deletion');
        let rejected = false;
        try { await service.refresh(job); } catch { rejected = true; }
        check(rejected && (await folderStatus()).state === 'restore', 'Deleted backup resumed automatically');
        check((await restoreFolder()).state === 'current', 'Unable to restore in the same profile after deletion');
        await storage.local.open();
        check(await storage.local.interest.count() === count, 'Restored incomplete data');
        storage.local.close();

        check(await service.deleteBackup(42), 'Second deletion failed');
        await service.createJob(null, null, [{name: 'interest'}]);
        await service.open();
        check((await service.read()).state === 'completed', 'New backup failed');
        check((await syncFolder()).state === 'conflict' && await manifest() === before,
            'Same account ID caused a previous folder to be overwritten');
        await disconnectFolder();

        differentOwner = true;
        window.confirm = text => {
            check(text.includes('Destination') && text.includes('42'), 'Missing migration source or destination');
            return allow;
        };
        const migrate = async () => {
            await service.createJob(null, 42, [{name: 'migrate/interest'}]);
            await service.open();
            return service.read();
        };
        check((await migrate()).state === 'failed' && !posts, 'Cancelled migration sent a request');
        allow = true;
        await storage.local.open();
        const record = await storage.local.interest.get(23);
        record.interest.is_private = true;
        await storage.local.interest.put(record);
        const skipped = await migrate();
        check(skipped.state === 'completed' && skipped.progress[0].skipped === 1 && !posts, 'Private comment submitted');
        record.interest.is_private = false;
        await storage.local.interest.put(record);
        storage.local.close();
        const failed = await migrate();
        check(failed.state === 'failed' && posts === 1 && !failed.completed.length &&
            failed.diagnostics.at(-1).status === 400 && !JSON.stringify(failed).includes('private-server-rejection'),
            'Rejected migration counted or exposed private response');
        check(await storage.global.account.count() === 1 && !await storage.global.account.get(43),
            'Migration created a bogus destination account');
        const zip = await storage.dump();
        check(inspectBackupZip(zip).accounts === 1, 'Migration produced an unreadable backup');
        check(await service.deleteBackup(42), 'Could not remove migration source');
        await storage.restoreBackupZip(zip);
        await storage.local.open();
        await storage.global.open();
        check(await storage.local.interest.count() === 1 && !await storage.global.account.get(43), 'ZIP restoration failed after migration');
    } finally {
        storage.global.close();
        storage.local.close();
        window.showSaveFilePicker = picker;
        window.fetch = original;
        window.confirm = confirmation;
    }
}
