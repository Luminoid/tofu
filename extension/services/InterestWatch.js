import Storage from '../storage.js';
import {INTERESTS_FILENAME, serializeInterests} from '../interests.js';

const REFRESH_INTERVAL_HOURS = 24;
const REFRESH_INTERVAL_MS = REFRESH_INTERVAL_HOURS * 60 * 60 * 1000;
const WATCH_LOCK = 'tofu.interests.watch';

export async function exportSnapshot(owner, file, isActive) {
    const storage = new Storage(Number(owner));
    try {
        if (!await storage.global.account.get(Number(owner))) throw new Error('本地备份已删除。');
        const rows = await storage.local.interest.toArray();
        if (!rows.length) throw new Error('没有可导出的标记。');
        return await writeSnapshot(file, serializeInterests(rows), isActive);
    } finally {
        storage.global.close();
        storage.local.close();
    }
}

export async function writeSnapshot(file, json, isActive) {
    if (!isActive() || await (await file.getFile()).text() === json) return false;
    const stream = await file.createWritable();
    try {
        await stream.write(json);
        if (!isActive()) {
            await stream.abort();
            return false;
        }
        await stream.close();
        return true;
    } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
    }
}

// No timer or file handle survives the user's tab. Each tick waits for the
// previous refresh to finish and any failure ends the subscription.
export default class InterestWatch {
    constructor(service, show) {
        this.service = service;
        this.show = show;
    }

    static eligible(job) {
        return job?.state === 'completed' && job.owner && !job.targetUserId && !job.localUserId
            && job.completed.includes('interest');
    }

    async refresh(job) {
        if (this.busy || (job && job.state !== 'completed')) return;
        // An active watch owns the file handle and will reset its timer.
        if (this.active) return this.update(false);
        this.busy = true;
        this.show('正在检查近期标记…');
        let message = '';
        try {
            await navigator.locks.request(WATCH_LOCK, {ifAvailable: true}, async lock => {
                if (!lock) {
                    message = '请在已开启自动导出的服务页刷新标记。';
                    return;
                }
                await this.service.refreshRecent(job);
            });
        } catch {
            message = '暂时无法刷新，请检查当前任务和备份状态。';
        } finally {
            this.busy = false;
            this.show(message);
        }
    }

    async start(job) {
        if (this.active || this.busy || !InterestWatch.eligible(job)) return;
        if (!confirm(`要为账号 ${job.owner} 开启自动导出吗？

豆伴会立即将影、音、书、游、剧的标记摘要写入所选 JSON 文件，覆盖原有内容。导出内容包括私密标记和历史保留条目，请选择专用文件。

豆伴会每 ${REFRESH_INTERVAL_HOURS} 小时检查一次近期标记，有变化时更新同一文件。关闭本页或遇到错误时，自动导出会停止。`)) return;
        try {
            const file = await window.showSaveFilePicker({
                suggestedName: INTERESTS_FILENAME,
                types: [{description: '豆瓣标记摘要（JSON）', accept: {'application/json': ['.json']}}]
            });
            await navigator.locks.request(WATCH_LOCK, {ifAvailable: true}, async lock => {
                if (!lock) {
                    this.show('其他页面已开启自动导出。');
                    return;
                }
                const {promise, resolve} = Promise.withResolvers();
                this.finish = resolve;
                this.active = true;
                const update = async first => {
                    if (this.update !== update || this.busy) return;
                    clearTimeout(this.timer);
                    this.busy = true;
                    this.show(first ? '正在导出标记摘要…' : '正在检查近期标记…');
                    try {
                        const changed = await this.service.refresh(job, {
                            initial: first, write: () => exportSnapshot(job.owner, file, () => this.update === update)
                        });
                        if (this.update !== update) return;
                        this.busy = false;
                        this.show(`${changed ? '已更新 JSON 文件' : '标记无变化'} · ${new Date().toLocaleString()} · 每 ${REFRESH_INTERVAL_HOURS} 小时检查一次，请保持本页打开。`);
                        this.timer = setTimeout(() => update(false), REFRESH_INTERVAL_MS);
                    } catch {
                        if (this.update === update) this.stop('自动导出已停止。请检查登录账号、任务状态和文件权限。');
                    }
                };
                this.update = update;
                await update(true);
                await promise;
            });
        } catch (error) {
            if (error.name !== 'AbortError') this.show('无法保存文件，请改用「浏览备份」手动导出。');
        }
    }

    stop(message = '自动导出已停止。') {
        this.active = false;
        this.busy = false;
        this.update = undefined;
        clearTimeout(this.timer);
        this.finish?.();
        this.show(message);
    }
}
