import {connectFolder, disconnectFolder, folderStatus, syncFolder, withLibraryLock} from '/services/FolderBackup.js';
import Service from '/service.js';

let folder, original;
const index = async () => JSON.parse(await (await (await folder.getFileHandle('tofu-backup.json')).getFile()).text());

export async function checkAutomaticFolder(refreshed = false) {
    if (!refreshed) {
        const root = await navigator.storage.getDirectory();
        folder = await root.getDirectoryHandle('automatic', {create: true});
        const initial = await connectFolder(folder);
        if (initial.state !== 'current') throw new Error('First automatic snapshot failed: ' + initial.state);
        const busy = await withLibraryLock(() => syncFolder());
        if (busy.state !== 'busy') throw new Error('Concurrent folder writes were not blocked');
        original = await index();
        return;
    }
    const updated = await index();
    const job = await (await Service.getInstance()).read();
    if ((await folderStatus({verify: true})).state !== 'current' || original.revision === updated.revision ||
        !job.diagnostics.some(entry => entry.code === 'folderSaved')) {
        throw new Error('Scheduled updates did not publish a new folder snapshot');
    }
    const {hash} = updated.databases[1].tables.interest[0];
    const data = await folder.getDirectoryHandle('tofu-data');
    const file = await (await data.getFileHandle(hash + '.json')).getFile();
    const records = JSON.parse(await file.text());
    if (records[0].interest.comment !== 'Updated') throw new Error('The watched change is missing from the backup');
    if (JSON.stringify(job.diagnostics).includes(hash)) throw new Error('File metadata in service logs');
    await disconnectFolder();
}
