import Storage from '../storage.js';
import {INTERESTS_FILENAME, serializeInterests} from '../interests.js';

const REFRESH_INTERVAL_HOURS = 24;
const REFRESH_INTERVAL_MS = REFRESH_INTERVAL_HOURS * 60 * 60 * 1000;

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

    async start(job) {
        if (this.active || !InterestWatch.eligible(job)) return;
        if (!confirm(`是否允许在本页打开期间每 ${REFRESH_INTERVAL_HOURS} 小时检查一次账号 ${job.owner} 的影、音、书、游、剧标记？将立即写入所选 JSON 文件，并在有变动时覆盖它。包括私密标记和历史保留条目，请选择专用文件。关闭本页或遇到错误时停止。`)) return;
        try {
            const file = await window.showSaveFilePicker({
                suggestedName: INTERESTS_FILENAME,
                types: [{description: '豆瓣标记 JSON', accept: {'application/json': ['.json']}}]
            });
            await navigator.locks.request('tofu.interests.watch', {ifAvailable: true}, async lock => {
                if (!lock) {
                    this.show('其他页面已开启自动更新。');
                    return;
                }
                const {promise, resolve} = Promise.withResolvers();
                this.finish = resolve;
                this.active = true;
                const update = async first => {
                    if (!this.active) return;
                    try {
                        const changed = await this.service.refresh(job, {
                            initial: first, write: () => exportSnapshot(job.owner, file, () => this.active)
                        });
                        if (!this.active) return;
                        this.show(`${changed ? '已写入' : '无变化'} · ${new Date().toLocaleString()} · 每 ${REFRESH_INTERVAL_HOURS} 小时检查一次，请保持此页打开。`);
                        this.timer = setTimeout(() => update(false), REFRESH_INTERVAL_MS);
                    } catch {
                        this.stop('更新失败或账号、任务已变化，自动更新已停止。请检查服务状态与文件权限。');
                    }
                };
                await update(true);
                await promise;
            });
        } catch (error) {
            if (error.name !== 'AbortError') this.show('无法保存文件，请改用「浏览备份」手动导出。');
        }
    }

    stop(message = '自动更新已停止。') {
        this.active = false;
        clearTimeout(this.timer);
        this.finish?.();
        this.show(message);
    }
}
