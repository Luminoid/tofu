'use strict';
import Settings from './settings.js';
import Job, {checkin} from './services/Job.js';
import Storage from './storage.js';
import TaskError, {diagnosticCounts} from './services/TaskError.js';
import {directStatusDenial, verificationURL} from './tasks/profilePages.js';
import {LIBRARY_LOCK as RUNNER, withLibraryLock, protectFolderBeforeDeletion, folderStatus} from './services/FolderBackup.js';

export const SERVICE_SETTINGS = {
    'service.debug': false,
    'service.requestInterval': 1000,
    'service.cloudinary': '',
};

const KEY = 'backupJob';
const SESSION = chrome.storage.session;

const TASKS = new Map([
    ['interest', '影/音/书/游/剧'], ['review', '评论'], ['status', '广播'],
    ['following', '关注'], ['follower', '被关注'], ['blacklist', '黑名单'], ['note', '日记'],
    ['photo', '相册'], ['annotation', '笔记'], ['doumail', '豆邮'], ['doulist', '豆列'],
    ['board', '留言板'], ['files', '同步图片'], ['migrate/interest', '标记影音书游剧'],
    ['migrate/annotation', '发布笔记'], ['migrate/follow', '加关注'],
    ['migrate/blacklist', '加黑名单'], ['migrate/review', '发布评论'], ['migrate/note', '发布日记']
]);

const MAX_DIAGNOSTICS = 200;
const MAX_RETAINED_PROBLEMS = 20;
const listProblems = new Set(['doulistRedirect', 'doulistDirectory', 'doulistConflict', 'doulistUnavailable',
    'doulistMarkup', 'doulistItemInvalid', 'doulistPagination', 'doulistCount']);
const summaryEvents = new Set(['annotationPages', 'doulistOwned', 'doulistFollowing', 'doulistSummary',
    'statusWebSummary', 'statusPartial', 'statusDetailDeferred', 'mailTotal', 'mailSystemFound', 'mailSystemMissing',
    'outboundSkipped', 'photoListInvalid', 'photoMetadata', 'photoCountMismatch']);
const taskEvents = new Set(['mailList', 'mailSaved', 'mailBatch', 'mailEstimate', 'mailWarning', 'mailDenied',
    'mailContact', 'statusPage', 'statusWebPage', 'statusFallback', 'statusRepeated', 'statusFormat',
    'photoFallback', 'annotationFallback', 'doulistFallback', 'doulistPage', 'doulistSaved', 'statusDetailCheck', 'statusDetailGap',
    ...listProblems, ...summaryEvents]);
const routineEvents = new Set(['started', 'resumed', 'taskStarted', 'taskCompleted', 'completed',
    'progress', 'info', 'mailList', 'mailTotal', 'mailSaved', 'mailBatch', 'folderSaved', 'statusPage', 'statusWebPage',
    'doulistOwned', 'doulistFollowing', 'doulistPage', 'doulistSaved', 'doulistSummary', 'annotationPages', 'statusDetailCheck',
    'statusWebSummary', 'mailSystemFound']);
const reasons = {
    timeout: '请求超时，请稍后重试。', network: '请求失败，请检查网络连接后重试。',
    quota: '浏览器存储空间不足，请释放空间后重试。', storage: '读写本地备份失败，请检查浏览器存储空间。',
    response: '返回内容异常，请确认登录后重试。', parse: '无法解析页面，请检查登录状态或页面格式。',
    runtime: '处理数据时发生错误，请查看服务日志。', stopped: '任务已停止。已保存的记录仍可导出。'
};

function activeTask(job) {
    const task = job.metrics?.task || (job.activeTask && job.tasks.find(name => !job.completed?.includes(name)));
    return TASKS.has(task) ? task : 'prepare';
}

export function isDiagnosticProblem(entry) {
    if (entry.code === 'request') return !entry.status || entry.status >= 400;
    if (entry.code === 'doulistOwned' || entry.code === 'doulistFollowing') return entry.count < entry.total;
    if (entry.code === 'doulistSaved') return entry.unavailable > 0;
    if (entry.code === 'doulistSummary') return entry.skipped > 0 || entry.unavailable > 0;
    return !routineEvents.has(entry.code);
}

function recordDiagnostic(job, details, task = activeTask(job)) {
    const entries = job.diagnostics ??= [];
    const entry = {time: Date.now(), task, ...details};
    entries.push(entry);
    if (entries.length > MAX_DIAGNOSTICS) {
        // Keep recent failures through noisy debug runs, leaving room for
        // the newest activity even if a job encounters many errors.
        const index = entries.findIndex(entry => !isDiagnosticProblem(entry));
        entries.splice(index >= 0 && index < MAX_RETAINED_PROBLEMS ? index : 0, 1);
    }
    return entry;
}

// Only fixed slots and the same sanitized entries used in the detailed log.
// Neither the number of requests nor the number of lists grows this store.
function recordTaskEvent(job, details, outcome = false) {
    const entry = recordDiagnostic(job, details);
    const {task, code} = entry;
    if (!TASKS.has(task) || !(outcome || summaryEvents.has(code) || listProblems.has(code))) return;
    const summaries = job.summaries ??= {};
    const summary = summaries[task] ??= {};
    if (outcome) summary.outcome = entry;
    else if (listProblems.has(code)) summary[code] ??= entry;
    else summary[code] = entry;
}

// Chrome session storage serializes the entries, so object identity cannot
// tell whether a saved summary is still present in the rolling log.
export function diagnosticEntries(job) {
    const recent = job?.diagnostics || [];
    const retained = Object.values(job?.summaries || {}).flatMap(Object.values).filter(entry =>
        !recent.some(row => row.time === entry.time && row.task === entry.task && row.code === entry.code &&
            Object.keys(entry).every(key => entry[key] === row[key])));
    return retained.length ? [...retained, ...recent].sort((a, b) => a.time - b.time) : recent;
}

function metrics(job, overall = false, now = Date.now()) {
    const run = job.metrics;
    if (!run) return {};
    const task = overall ? null : run.task;
    const progress = task && job.progress[job.tasks.indexOf(task)];
    return {
        ...diagnosticCounts(progress || {}),
        elapsed: Math.max(0, now - (task ? run.taskAt : run.startedAt)),
        requests: run.requests - (task ? run.offset : 0)
    };
}

function operation(url) {
    if (url.hostname === 'api.cloudinary.com') return 'upload';
    if (url.pathname === '/mine/') return 'login';
    if (url.pathname === '/doumail/') return 'mailList';
    if (url.pathname === '/doumail/system/') return 'mailSystem';
    if (url.pathname === '/j/doumail/loadmore') return 'mailHistory';
    if (/^\/people\/[^/]+\/photos\/?$/.test(url.pathname)) return 'albumIndex';
    if (/^\/photos\/album\/\d+/.test(url.pathname)) return 'albumPage';
    if (/^\/photos\/photo\/\d+/.test(url.pathname)) return 'photoDetail';
    if (/^\/people\/[^/]+\/doulists(?:\/|$)/.test(url.pathname)) return 'doulistIndex';
    if (/^\/rexxar\/api\/v2\/user\/[^/]+\//.test(url.pathname)) {
        const action = url.pathname.split('/')[6];
        if (['photo_albums', 'annotations', 'owned_doulists', 'following_doulists'].includes(action)) return action;
    }
    if (/^\/people\/[^/]+\/annotation\//.test(url.pathname)) return 'annotationIndex';
    if (/^\/annotation\/\d+\/?$/.test(url.pathname)) return 'annotationDetail';
    if (/^\/doulist\/\d+\/?$/.test(url.pathname)) return 'doulistItems';
    if (url.pathname.startsWith('/rexxar/api/v2/status/user_timeline/')) return 'statusList';
    if (url.pathname.startsWith('/rexxar/api/v2/status/')) return 'statusDetail';
    if (/^\/people\/[^/]+\/statuses\/?$/.test(url.pathname)) return 'statusWeb';
    if (/^\/rexxar\/api\/v2\/user\/[^/]+\/?$/.test(url.pathname)) return 'profile';
    if (/^\/(?:rexxar\/api|j|api)\//.test(url.pathname)) return 'api';
    return 'page';
}

// The service tab owns the DOM-dependent tasks. A Web Lock limits execution
// to one tab and is released automatically if that tab is closed. Other pages
// see only the job description and its latest progress, never the session.
export default class Service extends EventTarget {
    name = 'service';
    lastRequest = 0;

    static getInstance() {
        return this.instance ??= new Service().loadSettings();
    }

    async loadSettings() {
        Settings.apply(this, await Settings.load(SERVICE_SETTINGS));
        this.requestInterval = Math.max(1000, Number(this.requestInterval) || 1000);
        return this;
    }

    async read() {
        return (await SESSION.get(KEY))[KEY];
    }

    async save(job) {
        if (job.metrics) job.metrics.updatedAt = Date.now();
        await SESSION.set({[KEY]: job});
    }

    async deleteBackup(userId) {
        const id = Number(userId);
        if (!Number.isSafeInteger(id) || id <= 0) return false;
        return withLibraryLock(async () => {
            const db = new Storage();
            try {
                const account = await db.global.account.get(id);
                if (!account) return false;
                const current = await this.read();
                if (current?.state === 'queued') throw new TaskError('请先完成待处理的任务。');
                if (current && ([current.owner, current.localUserId, current.targetUserId].some(value => Number(value) === id)
                    || (current.targetUserId && current.targetUserId === account.userSymbol))) {
                    await SESSION.remove(KEY);
                }
                await protectFolderBeforeDeletion();
                if (!await db.drop(id)) return false;
            } finally {
                db.global.close();
            }
            await folderStatus({locked: true});
            return true;
        });
    }

    async createJob(targetUserId, localUserId, tasks, isOffline = false) {
        const names = tasks.map(({name}) => name.toLowerCase());
        // A long, interrupted inbox must not strand the selected lists.
        const inbox = names.indexOf('doumail');
        const lists = names.indexOf('doulist');
        if (inbox >= 0 && lists > inbox) {
            names.splice(lists, 1);
            names.splice(inbox, 0, 'doulist');
        }
        if (!names.length || names.some(name => !TASKS.has(name) || name.startsWith('migrate/') !== !!localUserId)
            || (localUserId && (targetUserId || isOffline)) || (isOffline && (!targetUserId || names.some(name => name !== 'files')))) {
            throw new TaskError('请选择有效的备份项目。');
        }
        return navigator.locks.request(RUNNER, {ifAvailable: true}, async lock => {
            if (!lock || (await this.read())?.state === 'queued') {
                throw new TaskError('已有任务，请先在服务页查看进度。');
            }
            const job = {
                id: crypto.randomUUID(), state: 'queued', targetUserId, localUserId, isOffline,
                tasks: names, completed: [], progress: [], message: '已收到任务'
            };
            await this.save(job);
            return job;
        });
    }

    async stop() {
        const job = await this.read();
        if (job?.state === 'running') {
            await SESSION.set({stopJob: job.id});
        }
    }

    async checkStop(job) {
        if ((await SESSION.get('stopJob')).stopJob === job.id) {
            throw new TaskError('任务已停止。已保存的记录仍可导出。');
        }
    }

    // Called only from the service page. Opening another view must never
    // launch the same job again or silently replay an interrupted write.
    async open() {
        await navigator.locks.request(RUNNER, {ifAvailable: true}, async lock => {
            if (!lock) return;
            const job = await this.read();
            if (job?.state === 'queued') {
                await this.execute(job);
            } else if (job?.state === 'running') {
                job.state = 'interrupted';
                job.message = '任务已中断。请确认登录账号后再继续备份。';
                recordTaskEvent(job, {code: 'interrupted', ...metrics(job, false, job.metrics?.updatedAt)}, true);
                delete job.metrics;
                await this.save(job);
            }
        });
    }

    async resume(id) {
        await navigator.locks.request(RUNNER, {ifAvailable: true}, async lock => {
            if (!lock) return;
            const job = await this.read();
            if (job?.id === id && Service.canResume(job)) {
                await this.execute(job);
            }
        });
    }

    static canResume(job) {
        return job && ['interrupted', 'failed', 'stopped'].includes(job.state)
            && job.tasks.every(name => name !== 'files' && !name.startsWith('migrate/'));
    }

    static taskLabel(name) {
        if (name === 'job') return '备份任务';
        return TASKS.get(name) || '准备任务';
    }

    startTask(job, name) {
        const run = job.metrics;
        // A retry replaces only this task's summaries. Its earlier detailed
        // events stay in the rolling log while there is still room.
        if (job.summaries) delete job.summaries[name];
        this.httpFailure = undefined;
        run.task = name;
        run.taskAt = run.lastProgress = Date.now();
        run.offset = run.lastCount = run.requests;
        recordDiagnostic(job, {code: 'taskStarted'});
    }

    reportProgress(job) {
        const run = job.metrics;
        if (!run?.task || (run.requests - run.lastCount < 10 && Date.now() - run.lastProgress < 30000)) return;
        run.lastCount = run.requests;
        run.lastProgress = Date.now();
        recordDiagnostic(job, {code: 'progress', ...metrics(job)});
    }

    completeTask(job) {
        recordTaskEvent(job, {code: 'taskCompleted', ...metrics(job)}, true);
        delete job.metrics.task;
        delete job.activeTask;
    }

    incompleteTask(job, details) {
        recordTaskEvent(job, {...metrics(job), ...details}, true);
        delete job.metrics.task;
        delete job.activeTask;
    }

    reportFolder(job, result) {
        if (job.incremental) job.folderState = result.state;
        if (result.state === 'off') return;
        if (result.state === 'current') {
            recordDiagnostic(job, {code: 'folderSaved', written: result.written, reused: result.reused});
        } else {
            recordDiagnostic(job, {code: result.state === 'permission' ? 'folderPermission' : 'folderFailure'});
        }
    }

    // The service session may already have expired. The runner checks the
    // logged-in account and its existing full backup before writing anything.
    async refreshRecent(previous) {
        await withLibraryLock(async () => {
            const current = await this.read();
            if (current?.id !== previous?.id || current?.owner !== previous?.owner || (current && current.state !== 'completed')) {
                throw new TaskError('当前任务已变化。');
            }
            const job = {
                id: crypto.randomUUID(), owner: current?.owner, tasks: ['interest'],
                incremental: true, progress: [], completed: []
            };
            await this.execute(job);
        });
    }

    // Validate after the picker returns. Keep the runner lock through the
    // file commit so neither a replacement task nor deletion can race it.
    async refresh(previous, {initial = false, write} = {}) {
        return navigator.locks.request(RUNNER, {ifAvailable: true}, async lock => {
            const current = await this.read();
            if (!lock || !current || current.id !== previous.id || current.state !== 'completed'
                || current.owner !== previous.owner || !current.owner || current.targetUserId
                || current.localUserId || !current.completed.includes('interest')) {
                throw new TaskError('当前任务已变化。');
            }
            if (initial) {
                const {userInfo} = await checkin(url => this.fetch(current, url));
                if (String(userInfo.id) !== current.owner) throw new TaskError('登录账号已变化。');
            } else {
                const job = {
                    id: previous.id, owner: previous.owner, tasks: ['interest'],
                    incremental: true, progress: [], completed: [], diagnostics: current.diagnostics || [],
                    summaries: current.summaries || {}
                };
                await this.execute(job);
                if (job.state !== 'completed') throw new TaskError(job.message);
            }
            return write?.();
        });
    }

    async execute(job) {
        await SESSION.remove('stopJob');
        delete job.activeTask;
        this.httpFailure = undefined;
        job.metrics = {startedAt: Date.now(), requests: 0};
        recordDiagnostic(job, {code: Service.canResume(job) ? 'resumed' : 'started'}, 'job');
        job.state = 'running';
        job.message = '正在准备任务，请保持此服务页打开。';
        await this.save(job);
        try {
            const tasks = [];
            for (const name of job.tasks) {
                if (!TASKS.has(name)) throw new TaskError('未知的任务类型。');
                if (job.completed.includes(name)) continue;
                const {default: TaskClass} = await import('./tasks/' + name + '.js');
                tasks.push({name, task: new TaskClass()});
            }
            // Legacy log calls pass record titles, IDs and server messages.
            // Only keep their severity and task counters, never their arguments.
            this.logger = {
                info: () => this.debug && recordDiagnostic(job, {code: 'info'}),
                warning: () => recordDiagnostic(job, {code: 'warning', ...metrics(job)}),
                event: (code, context) => {
                    if (!taskEvents.has(code) || (!this.debug && (code === 'mailBatch' || code === 'doulistPage'))) return;
                    recordTaskEvent(job, {code, ...diagnosticCounts(context)});
                }
            };
            const runner = new Job(this, job, tasks);
            const incomplete = await runner.run();
            if (incomplete?.length) {
                job.state = 'failed';
                job.message = incomplete.join(' ');
            } else {
                job.state = 'completed';
                job.message = job.tasks.some(name => name === 'files' || name.startsWith('migrate/'))
                    ? '任务完成。请核对成功和跳过的项目数量。' : '任务完成。请到「浏览备份」选择账号并导出。';
                if (job.incremental) {
                    job.message = '已检查近期标记。';
                    if (job.folderState === 'current') job.message += '文件夹备份已更新。';
                    else if (job.folderState !== 'off') job.message += '文件夹尚未更新，请到「浏览备份」检查连接。';
                }
                if (job.progress?.[job.tasks.indexOf('status')]?.skipped) {
                    job.message += ' 广播有 1 条待核对，可新建广播任务补查。';
                }
                recordDiagnostic(job, {code: 'completed', ...metrics(job, true)}, 'job');
            }
        } catch (error) {
            const stopped = (await SESSION.get('stopJob')).stopJob === job.id;
            job.state = stopped ? 'stopped' : 'failed';
            const details = stopped ? {code: 'stopped'} : TaskError.diagnostic(error);
            // Some tasks handle a 404 themselves. Preserve that behavior and
            // only report the last HTTP failure when they throw a TaskError.
            if (details.code === 'task' && this.httpFailure) {
                Object.assign(details, {code: 'http', stage: 'fetch', status: this.httpFailure});
            }
            recordTaskEvent(job, {...metrics(job), ...details}, true);
            const reason = !stopped && error instanceof TaskError ? error.message :
                reasons[details.code] || reasons.runtime;
            job.message = [job.activeTask, reason].filter(Boolean).join('，');
        } finally {
            delete this.logger;
            delete job.metrics;
        }
        await this.save(job);
    }

    async fetch(job, resource, init = {}, expectedCK) {
        const url = new URL(resource instanceof Request ? resource.url : resource);
        const method = String(init.method || resource.method || 'GET').toUpperCase();
        const douban = url.hostname === 'douban.com' || url.hostname.endsWith('.douban.com');
        const media = method === 'GET' && /(^|\.)doubanio\.com$/.test(url.hostname);
        const upload = method === 'POST' && url.hostname === 'api.cloudinary.com'
            && /^\/v1_1\/[\w-]+\/image\/upload$/.test(url.pathname) && job.tasks?.includes('files');
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !(douban || media || upload)) {
            throw new TaskError('不支持的请求地址。');
        }
        const wait = this.lastRequest + this.requestInterval - Date.now();
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        await this.checkStop(job);
        if (douban && expectedCK && (await chrome.cookies.get({url: 'https://m.douban.com/', name: 'ck'}))?.value !== expectedCK) {
            throw new TaskError('登录状态已变化，请重新确认账号。', {code: 'login', stage: 'login'});
        }
        this.lastRequest = Date.now();
        const headers = new Headers(douban ? init.headers : undefined);
        headers.delete('X-Override-Referer');
        headers.delete('X-Override-Origin');
        let response;
        const startedAt = Date.now();
        const requests = job.metrics && ++job.metrics.requests;
        try {
            response = await fetch(resource, {
                ...init, headers, credentials: douban && init.credentials !== 'omit' ? 'include' : 'omit',
                redirect: !douban || method !== 'GET' ? 'error' : init.redirect || 'follow',
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(30000)
            });
        } catch (error) {
            throw TaskError.annotate(error, {stage: 'fetch'});
        } finally {
            if (this.debug && requests) {
                const {page, conversation, batch} = metrics(job);
                recordDiagnostic(job, {
                    code: 'request', requests, operation: operation(url),
                    method: ['GET', 'POST'].includes(method) ? method : 'OTHER',
                    elapsed: Math.max(0, Date.now() - startedAt),
                    ...diagnosticCounts({page, conversation, batch, status: response?.status})
                });
            }
        }
        // The broadcast task checks the refusal body for login and rate
        // limits before deciding whether it can continue with the web list.
        if (job.metrics?.task === 'status' && method === 'GET' && directStatusDenial(url, response)) {
            this.httpFailure = undefined;
            return response;
        }
        this.httpFailure = Number.isInteger(response.status) && response.status >= 400 && response.status <= 599
            ? response.status : undefined;
        if (douban && ([401, 403, 418, 429].includes(response.status) || verificationURL(response.url))) {
            if (response.status === 200) recordDiagnostic(job, {code: 'verificationRedirect', operation: operation(url)});
            throw new TaskError('豆瓣要求登录或验证，或访问过于频繁。请在豆瓣确认账号，稍后再试。',
                {stage: 'fetch', code: 'login', status: response.status});
        }
        return response;
    }
}
