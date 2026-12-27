import {authorizeFolder, connectFolder, disconnectFolder, folderStatus, mergeFolder, previewFolderMerge,
    restoreFolder, syncFolder, withLibraryLock} from '../services/FolderBackup.js';

const summaries = {
    off: '尚未连接。选择文件夹后，豆伴会在任务结束时自动保存备份。',
    ready: '已连接。首次备份账号后，豆伴会自动保存数据。',
    current: '文件夹备份已是最新。',
    pending: '本地数据有变化，请保存到文件夹。',
    permission: '原文件夹的访问权限已失效。请选择「重新授权」，允许豆伴继续读写备份。',
    unavailable: '此浏览器无法使用文件夹备份。请下载数据库 ZIP，重装后可从 ZIP 恢复。',
    error: '未能确认备份状态。请检查文件夹权限和剩余空间后重试。',
    conflict: '文件夹备份与本机不一致。点击「合并备份」可先预览结果，也可以另选空文件夹保存本机数据。',
    preview: '尚未写入数据。请核对合并结果，确认备份来源可信。',
    mismatch: '文件夹与本机的备份账号不一致，无法合并。请选择相同账号的备份或另选空文件夹。',
    stale: '预览后本机或文件夹中的数据已变化，本次未合并。请重新预览。',
    reselect: '原文件夹的自动保存已停用。如要合并，请重新选择该文件夹并核对账号。',
    interrupted: '本机合并中断，部分账号可能已合并。文件夹未改写，自动保存已暂停。请检查本机剩余空间并重新预览。',
    mergePending: '已合并到本机，文件夹备份尚未更新。请检查文件夹权限和剩余空间后重试保存。',
    invalid: '未能验证所选文件夹中的备份。请保留原文件，检查备份是否完整或另选空文件夹。',
    restore: '发现已有备份。请核对下方信息，再恢复到本机。',
    zip: '发现 tofu-db-backup.zip。确认后可从这个文件恢复。',
    zipOnly: '此文件夹只有数据库 ZIP。合并需要包含 tofu-backup.json 和 tofu-data 的备份文件夹。',
    busy: '有任务正在进行，请等待任务结束后再检查。'
};

function summaryDetails(status) {
    const parts = [];
    const date = new Date(status.savedAt);
    if (status.savedAt && Number.isFinite(date.getTime())) {
        parts.push('上次保存于 ' + date.toLocaleString('zh-CN', {hour12: false}));
    }
    for (const [key, unit] of [['accounts', '个账号'], ['records', '条记录']]) {
        if (Number.isSafeInteger(status[key]) && status[key] >= 0) parts.push(status[key].toLocaleString('zh-CN') + ' ' + unit);
    }
    return parts.join(' · ');
}

const byId = id => document.getElementById(id);
const needsCopy = status => status.state !== 'current' && status.hasData !== false;

function renderPreview(preview, candidate) {
    byId('folder-merge-accounts').textContent = '涉及 ' + preview.accounts.toLocaleString('zh-CN') + ' 个账号。';
    for (const row of byId('folder-merge-counts').querySelectorAll('[data-count]')) {
        const key = row.dataset.count;
        if (key === 'deleted') continue;
        row.cells[1].textContent = preview[key].toLocaleString('zh-CN');
        row.cells[2].textContent = preview.marks[key].toLocaleString('zh-CN');
    }
    const destination = candidate ? '刚选择的文件夹' : '当前连接的文件夹';
    byId('folder-merge-effect').textContent = '确认后，合并结果会写入本机和' + destination +
        '，以后的备份也会自动保存到该文件夹。取消不会更改现有连接。';
}

export default class FolderPanel {
    constructor(refreshAccounts) {
        this.panel = byId('folder-backup');
        this.refreshAccounts = refreshAccounts;
        byId('folder-connect').onclick = () => this.run('正在检查文件夹…', async () => {
            const handle = await window.showDirectoryPicker({id: 'tofu-backup', mode: 'readwrite'});
            const status = await connectFolder(handle);
            // A conflicting selection has not replaced the connected folder.
            // Keep the handle in this panel only until the user decides.
            return ['conflict', 'zipOnly'].includes(status.state) ? {...status, candidate: handle} : status;
        });
        byId('folder-authorize').onclick = () => this.run('正在请求授权…', authorizeFolder);
        byId('folder-sync').onclick = () => this.run('正在保存备份，请保持此页打开…', syncFolder);
        byId('folder-refresh').onclick = () => this.refresh();
        byId('folder-restore').onclick = () => this.restore();
        byId('folder-merge').onclick = () => this.merge(false);
        byId('folder-merge-confirm').onclick = () => this.merge(true);
        byId('folder-merge-cancel').onclick = () => {
            if (this.busy || !this.status?.preview) return;
            if (this.status.candidate) {
                this.refresh().then(() => byId('folder-status').focus());
                return;
            }
            this.render({state: 'conflict'});
            byId('folder-merge').focus();
        };
        byId('folder-disconnect').onclick = () => {
            if (confirm('断开后不再自动保存。现有的备份文件会保留。是否断开？')) {
                this.run('正在断开连接…', disconnectFolder);
            }
        };
        byId('folder-export').onclick = () => byId('backup-db').click();
        byId('folder-import').onclick = () => byId('restore-db').click();
        byId('reload-extension').onclick = () => this.reloadExtension();
        chrome.storage.local?.onChanged?.addListener(changes => {
            const status = changes.folderBackupStatus?.newValue;
            // Other tabs report the active destination, which may differ
            // from the one awaiting confirmation. The service rechecks on apply.
            if (status && !this.busy && !this.status?.candidate && !this.status?.preview) this.render(status);
        });
        window.addEventListener('hashchange', () => {
            if (location.hash !== '#new-task') this.refresh();
        });
        // Creating a job immediately needs the same lock as a folder probe.
        if (location.hash !== '#new-task') this.refresh();
    }

    refresh() {
        const verify = location.hash === '#update';
        byId('update').hidden = !verify;
        byId('update-link').hidden = verify;
        byId('restore').hidden = location.hash !== '#restore';
        return this.run(verify ? '正在核对备份文件…' : '正在检查备份状态…', () => folderStatus({verify}));
    }

    async run(message, action) {
        if (this.busy) return;
        this.busy = true;
        this.panel.setAttribute('aria-busy', 'true');
        const buttons = this.panel.querySelectorAll('button');
        for (const button of buttons) button.disabled = true;
        const feedback = byId('folder-feedback');
        feedback.textContent = message;
        feedback.hidden = false;
        try {
            const status = await action();
            if (status) this.render(status);
            feedback.hidden = true;
            return status;
        } catch (error) {
            if (error?.state === 'busy') {
                this.render({state: 'busy'});
                feedback.hidden = true;
                return;
            }
            feedback.hidden = error?.name === 'AbortError';
            feedback.textContent = '操作未完成。请检查文件夹权限或等待当前任务结束后重试。';
            if (!this.status) this.render({state: 'error'});
        } finally {
            this.panel.removeAttribute('aria-busy');
            for (const button of buttons) button.disabled = false;
            this.busy = false;
        }
    }

    render(status) {
        this.status = status;
        const {state, hasData, candidate, preview, retry} = status;
        const supported = typeof window.showDirectoryPicker === 'function' && state !== 'unavailable';
        const linked = !candidate && !['off', 'unavailable', 'busy'].includes(state);
        const recover = ['restore', 'zip'].includes(state) && hasData !== true;
        let message = summaries[retry || state] || summaries.error;
        if (!supported && state === 'off') message = summaries.unavailable;
        if (candidate && state === 'permission') message = '无法读取所选文件夹，请重新选择文件夹并授权。';
        if (state === 'current' && status.merged) message = '已合并到本机。' + message;
        if (status.refreshFailed) message += ' 请刷新页面查看合并后的账号。';
        byId('folder-status').textContent = message;
        const details = byId('folder-details');
        details.textContent = summaryDetails(status);
        details.hidden = !details.textContent;
        byId('folder-actions').hidden = !!preview;
        byId('folder-merge').hidden = !['conflict', 'interrupted'].includes(state);
        byId('folder-merge-preview').hidden = !preview;
        if (preview) renderPreview(preview, candidate);
        byId('folder-connect').hidden = !supported;
        byId('folder-connect').textContent = linked || candidate ? '另选文件夹' : '选择文件夹';
        byId('folder-connect').classList.toggle('is-link', !linked && state !== 'conflict');
        byId('folder-authorize').hidden = state !== 'permission' || !!candidate;
        byId('folder-restore').hidden = !recover;
        byId('folder-restore').textContent = state === 'zip' ? '恢复文件夹中的 ZIP' : '恢复文件夹备份';
        const retrySave = state === 'error' || state === 'mergePending';
        byId('folder-sync').hidden = !retrySave && !['current', 'pending'].includes(state);
        byId('folder-sync').textContent = retrySave ? '重试保存' : '立即保存';
        byId('folder-sync').classList.toggle('is-link', retrySave || state === 'pending');
        byId('folder-disconnect').hidden = !linked;
        byId('folder-export').hidden = hasData === false || (supported && !needsCopy(status));
        byId('folder-import').hidden = supported && location.hash !== '#restore';
        byId('folder-progress').hidden = state !== 'busy' && retry !== 'busy';
        byId('backup-warning').hidden = !needsCopy(status);
    }

    async merge(confirm) {
        const expected = confirm ? ['preview'] : ['conflict', 'interrupted'];
        if (this.busy || !expected.includes(this.status?.state)) return;
        const {candidate, preview} = this.status;
        const message = confirm ? '正在合并并保存备份，请保持此页打开…' : '正在核对两份备份，准备合并预览…';
        const status = await this.run(message, async () => {
            const result = confirm ? await mergeFolder(preview) : await previewFolderMerge(candidate);
            if (result.state === 'interrupted') return result;
            if (result.merged) {
                try {
                    await this.refreshAccounts();
                } catch {
                    return {...result, refreshFailed: true};
                }
                return result;
            }
            // Retrying must compute a fresh preview for the same destination.
            if (['stale', 'busy', 'error'].includes(result.state)) {
                return {state: 'conflict', candidate, retry: result.state};
            }
            return {...result, candidate};
        });
        if (status) byId(status.preview ? 'folder-merge-title' : 'folder-status').focus();
    }

    async restore() {
        if (this.status?.hasData === true || !['restore', 'zip'].includes(this.status?.state)) return;
        if (!confirm('将把所选备份中的全部账号和私密记录恢复到此浏览器。请确认备份来源可信。是否恢复？')) return;
        const status = await this.run('正在恢复备份，请保持此页打开…', async () => {
            const result = await restoreFolder();
            await this.refreshAccounts();
            return result;
        });
        if (status?.state === 'current') {
            byId('restore').hidden = true;
            byId('folder-status').textContent = '已恢复到此浏览器。' + summaries.current;
        }
    }

    reloadExtension() {
        return this.run('正在核对备份文件…', () => withLibraryLock(async () => {
            const {backupJob} = await chrome.storage.session.get('backupJob');
            if (['queued', 'running'].includes(backupJob?.state)) return {state: 'busy'};
            const status = await folderStatus({verify: true, locked: true});
            if (status.state === 'busy') return status;
            const warning = needsCopy(status)
                ? '尚未确认最新的文件夹备份。建议先取消并保存，或确认你已保管好数据库 ZIP。\n' : '';
            if (confirm(warning + '重新加载会关闭扩展页面并清除任务进度。是否继续？')) chrome.runtime.reload();
            return status;
        }));
    }
}
