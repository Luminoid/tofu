import TaskError, {diagnosticCounts} from './TaskError.js';
import Task from './Task.js';
import Storage from '../storage.js';
import {beginLibraryChange, libraryChanged} from './FolderBackup.js';

const outboundSources = new Set(['interest', 'photo', 'status', 'annotation', 'review', 'note', 'blacklist', 'following']);
const partialResults = new Set(['statusIncomplete', 'photoIncomplete', 'mailIncomplete', 'mailContact',
    'annotationIncomplete', 'doulistIncomplete']);

export async function getUserInfo(request, ck, uid) {
    const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + encodeURIComponent(uid));
    url.searchParams.set('ck', ck);
    url.searchParams.set('for_mobile', '1');
    const response = await request(url);
    const profile = response.ok && await response.json().catch(() => null);
    if (!profile || !/^\d+$/.test(profile.id)) {
        throw new TaskError('无法读取账号资料，请在豆瓣确认登录后重试。');
    }
    return profile;
}

// /mine/ may redirect directly to the signed-in user's profile. A login
// redirect must stop the job, never open another window or start a new job.
export async function checkin(request) {
    const mine = await request('https://m.douban.com/mine/');
    const page = new URL(mine.url);
    const profile = page.pathname.match(/^\/(?:people|user)\/([\w.-]+)\/?$/);
    if (!mine.ok || !['www.douban.com', 'm.douban.com'].includes(page.hostname)
        || (!profile && !/^\/mine\/?$/.test(page.pathname))) {
        throw new TaskError('请先登录豆瓣，再回到此页继续。');
    }
    let uid = profile?.[1];
    if (!uid) {
        const document = Task.parseHTML(await mine.text(), page.href);
        const link = document.querySelector('.profile .basic-info a[href*="/people/"]');
        uid = document.querySelector('#user')?.getAttribute('value')
            || link?.pathname.match(/^\/people\/([\w.-]+)\/?$/)?.[1];
    }
    // Only the request verification field is needed. The browser attaches
    // the login session itself, and no cookies enter a job or database.
    const ck = (await chrome.cookies.get({url: 'https://m.douban.com/', name: 'ck'}))?.value;
    if (!uid || !ck) throw new TaskError('请先登录豆瓣，再回到此页继续。');
    const userInfo = await getUserInfo(request, ck, uid);
    return {userInfo, cookies: {ck}};
}

export default class Job {
    constructor(service, job, tasks) {
        this.service = service;
        this.job = job;
        this.tasks = tasks;
        this.readOnly = !job.tasks.some(name => name === 'files' || name.startsWith('migrate/'));
    }

    async run() {
        const {service, job} = this;
        let session;
        const request = async (resource, init) => {
            await this.report();
            return service.fetch(job, resource, init, session?.cookies.ck);
        };
        session = job.isOffline ? null : await checkin(request);
        if (session) {
            if (job.owner && job.owner !== String(session.userInfo.id)) {
                throw new TaskError('登录账号已变化，请切换回原账号或新建任务。');
            }
            job.owner = String(session.userInfo.id);
            await service.save(job);
        }
        const user = job.isOffline ? null : job.targetUserId
            ? await getUserInfo(request, session.cookies.ck, job.targetUserId)
            : session.userInfo;
        const userId = Number(user?.id || job.targetUserId);
        const storage = new Storage(job.localUserId || userId);
        if (globalThis.indexedDB) await Storage.recoverInterruptedRestore();
        try {
            await storage.global.open();
            let targetUser = user;
            if (job.isOffline || job.localUserId || job.incremental) {
                const source = await storage.global.account.get(storage.userId);
                if (!source || !(await indexedDB.databases()).some(db => db.name === storage.local.name)) {
                    throw new TaskError('未找到此账号的备份，请重新选择账号。');
                }
                if (job.incremental && (source.isOther || !(await storage.local.table('version').get('interest'))?.version)) {
                    throw new TaskError('请先为当前登录账号完整备份一次「影/音/书/游/剧」。');
                }
                if (job.isOffline) targetUser = source.userInfo;
                if (job.localUserId && !confirm(`将从本地账号 ${storage.userId} 迁移到当前登录的「${user.name}」(${userId})。这会在目标账号发布内容或更改关注和黑名单，无法自动撤销。确认迁移？`)) {
                    throw new TaskError('已取消迁移。');
                }
            }
            let incremental = await beginLibraryChange();
            // Register only accounts with a real local database. Migration
            // reads the source backup without creating a destination backup.
            await storage.local.open();
            if (!job.isOffline && !job.localUserId) {
                await storage.global.account.put({
                    userId, username: user.name, userSymbol: user.uid, userInfo: user,
                    updated: Date.now(), isOther: !!job.targetUserId
                });
            }
            const jobId = await storage.global.job.add({
                userId: storage.userId, created: Date.now(), progress: {}, tasks: job.tasks
            });
            const incomplete = [];
            for (const entry of this.tasks) {
                if (entry !== this.tasks[0]) incremental = await beginLibraryChange();
                try {
                    await this.runTask(entry, request, jobId, session, storage, targetUser, incremental);
                } catch (error) {
                    // Only explicit, recoverable gaps may advance a read-only job.
                    // Never continue after a login, network, storage or stop error.
                    const details = TaskError.diagnostic(error);
                    if (!partialResults.has(details.code) || !this.readOnly) throw error;
                    // Persist successfully committed records even if this is the
                    // last task. Its version remains unconfirmed until a full run.
                    service.reportFolder(job, await libraryChanged(storage.userId, incremental ? entry.name : null));
                    incomplete.push(entry.task.name + '，' + error.message);
                    service.incompleteTask(job, details);
                    await service.save(job);
                }
            }
            return incomplete;
        } finally {
            storage.global.close();
            storage.local.close();
        }
    }

    async runTask({name, task}, request, jobId, session, storage, user, incremental) {
        const {service, job} = this;
        await service.checkStop(job);
        task.init(request, service.logger, jobId, session, storage.local, user, !!job.targetUserId);
        task.incremental = !!job.incremental;
        if (name === 'status') task.allowSingleGap = this.readOnly;
        // The inbox has to be scanned before the conversation count is known.
        if (name === 'doumail') task.total = task.discovered = task.messages = 0;
        if (['status', 'doulist', 'photo', 'annotation'].includes(name)) task.total = 0;
        job.activeTask = task.name;
        job.message = '正在处理「' + task.name + '」，请保持此服务页打开。';
        service.startTask(job, name);
        await this.report();
        try {
            // An incomplete scan can leave formerly public rows in the
            // library. Keep them browsable but ineligible for sending.
            const versions = storage.local.table('version');
            const protectsOutbound = outboundSources.has(name);
            const pending = protectsOutbound && await versions.get(name);
            if (pending && !pending.pending) await versions.update(name, {pending: true});
            await task.run();
            // A partial scan may return with its previous version pending.
            // Bind confirmation to this full job, never to an earlier one.
            if (protectsOutbound && !job.incremental && (await versions.get(name))?.version === jobId) {
                await versions.update(name, {verifiedMergeVersion: jobId});
            }
            // Full scans publish their own version. A successful incremental
            // scan can clear only the marker that it created itself.
            if (job.incremental && pending && !pending.pending) await versions.update(name, {pending: false});
            job.completed.push(name);
        } finally {
            // Errors can occur after a batch was saved but before the next
            // request. The service will persist this snapshot with the error.
            this.snapshot();
        }
        // The runner lock stays held until the folder index is committed.
        // A write error leaves the local task complete and the folder pending.
        const result = await libraryChanged(storage.userId, incremental ? name : null);
        service.reportFolder(job, result);
        service.completeTask(job);
        await service.save(job);
    }

    snapshot() {
        const {job} = this;
        for (const {name, task} of this.tasks) {
            if (task.completion === undefined) continue;
            const index = job.tasks.indexOf(name);
            const {completion = 0, total = 0, skipped} = diagnosticCounts(task);
            job.progress[index] = {
                name: task.name, total, completion, done: job.completed.includes(name)
            };
            if (skipped) job.progress[index].skipped = skipped;
            if (name === 'doumail') {
                const {discovered, messages, page, conversation, batch} = task;
                Object.assign(job.progress[index], diagnosticCounts({discovered, messages, page, conversation, batch}));
            } else if (name === 'status') {
                Object.assign(job.progress[index], diagnosticCounts({page: task.page, stored: task.stored}));
            }
        }
    }

    async report() {
        this.snapshot();
        this.service.reportProgress(this.job);
        await this.service.save(this.job);
    }
}
