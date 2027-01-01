import assert from 'node:assert/strict';
import test from 'node:test';
import {INTERESTS_FILENAME, exportInterest, serializeInterests} from '../extension/interests.js';
import Job, {checkin} from '../extension/services/Job.js';
import TaskError from '../extension/services/TaskError.js';
import Storage from '../extension/storage.js';
import Doumail from '../extension/tasks/doumail.js';
import Doulist from '../extension/tasks/doulist.js';
import Interest from '../extension/tasks/interest.js';
import Status from '../extension/tasks/status.js';

const session = {
    data: {},
    async get(key) { return {[key]: structuredClone(this.data[key])}; },
    async set(change) { Object.assign(this.data, structuredClone(change)); },
    async remove(key) { delete this.data[key]; }
};
globalThis.chrome = {storage: {session}, cookies: {get: async () => ({value: 'verification'})}};
const {default: Service, diagnosticEntries, isDiagnosticProblem} = await import('../extension/service.js');

const subject = {
    id: '456', subject: {id: '123', title: 'Example', rating: {value: 8.5}, imdb_id: 'tt33764258'},
    create_time: '2026-10-11 10:30:00', comment: 'Okay', status: 'done', rating: {value: 3}
};

test('flat export uses subject ID and personal score with a stable date', () => {
    const row = {type: 'movie', interest: subject, account: {secret: 'x'}, history: {'1': 'old'}};
    assert.deepEqual(exportInterest(row), {
        source: 'douban', id: '123', kind: 'movie', title: 'Example', imdbID: 'tt33764258',
        url: 'https://movie.douban.com/subject/123/', status: 'done',
        date: '2026-10-11T02:30:00.000Z', rating: 3, description: 'Okay', tags: []
    });
    for (const type of ['book', 'music', 'game', 'drama']) {
        const entry = exportInterest({type, interest: {...subject, rating: undefined}});
        assert.equal(entry.kind, type === 'music' ? 'album' : type);
        assert.equal(entry.rating, null);
        assert.equal(entry.imdbID, undefined);
    }
});

test('a standalone JSON reader can parse a complete snapshot without account metadata', () => {
    const comment = '第一行\n"第二行" 🎧';
    const rows = [
        {type: 'music', interest: {...subject, comment, tags: ['现场', 'live'], cookies: 'private'}, history: {old: true}},
        {type: 'book', interest: {subject: {id: '456', title: 'Book'}, status: 'wish'}, removedBySource: true}
    ];
    assert.equal(INTERESTS_FILENAME, 'douban-interests.json');
    const json = serializeInterests(rows);
    const items = JSON.parse(json);
    assert.equal(items.length, 2);
    assert.equal(items[0].description, comment);
    assert.deepEqual(items[0].tags, ['现场', 'live']);
    assert.equal(items[1].removedBySource, true);
    assert.equal(items[1].rating, null);
    assert.doesNotMatch(json, /private|cookies|history/);
});

test('game marks export only a sanitized Douban cover across alternate image shapes', () => {
    const path = 'https://img3.doubanio.com/view/game/public/box.webp';
    const url = path + '?ck=secret#private';
    const cover = fields => exportInterest({type: 'game', interest: {...subject, subject: {...subject.subject, ...fields}}}).image;
    for (const fields of [
        {pic: {large: {url}}}, {pic: {normal: url}}, {pic: url}, {cover_url: url},
        {cover: {medium: {url}}}, {image: {url}}, {icon: {small: url}},
        {pic: {large: 'https://cdn.invalid/file', normal: url}}
    ]) assert.equal(cover(fields), path);
    for (const value of ['file:///tmp/p.jpg', 'https://douban.com.invalid/p', 'https://user@img.doubanio.com/p', 'private', 42]) {
        assert.equal(cover({pic: value}), undefined);
    }
});

test('profile redirect is accepted and login redirects fail without opening a page', async () => {
    const profile = {id: '42', name: 'Demo'};
    const calls = [];
    const result = await checkin(async url => {
        calls.push(String(url));
        if (calls.length === 1) return {ok: true, url: 'https://m.douban.com/people/42/'};
        return Response.json(profile);
    });
    assert.deepEqual(result.userInfo, profile);
    assert.equal(calls.length, 2);
    await assert.rejects(checkin(async () => ({ok: true, url: 'https://accounts.douban.com/login'})), /登录/);
});

test('new page can claim a job exactly once and failure remains visible', async () => {
    const input = new Service();
    const id = (await input.createJob(null, null, [{name: 'Interest'}])).id;
    await assert.rejects(input.createJob(null, null, [{name: 'Interest'}]), /已有任务/);
    const requests = [];
    const previous = globalThis.fetch;
    try {
        globalThis.fetch = async (url, init) => {
            requests.push(init.credentials);
            return new Response(null, {status: 403});
        };
        const view = new Service();
        await Promise.all([view.open(), new Service().open()]);
        const state = await view.read();
        assert.equal(state.state, 'failed');
        assert.match(state.message, /登录/);
        assert.equal(state.id, id);
        const {time, elapsed, ...diagnostic} = state.diagnostics.at(-1);
        assert(Number.isFinite(time) && elapsed >= 0);
        assert.deepEqual(diagnostic, {task: 'prepare', stage: 'fetch', code: 'login', status: 403, requests: 1});
        assert.deepEqual(requests, ['include']);
        await view.open();
        assert.equal(requests.length, 1);
        assert(!JSON.stringify(state).includes('verification'));
    } finally {
        globalThis.fetch = previous;
    }
});

test('interrupted tasks do not restart on their own, writes cannot be resumed', async () => {
    const view = new Service();
    await view.save({state: 'running', tasks: ['interest']});
    await view.open();
    assert.equal((await view.read()).state, 'interrupted');
    assert.equal((await view.read()).diagnostics[0].code, 'interrupted');
    assert(Service.canResume(await view.read()));
    assert(!Service.canResume({state: 'failed', tasks: ['migrate/interest']}));
    assert(!Service.canResume({state: 'interrupted', tasks: ['files']}));
});

test('network and timeout failures survive a retry without exposing request details', async t => {
    const view = new Service();
    const {id} = await view.createJob(null, null, [{name: 'Interest'}]);
    const secret = 'https://example.test/people/private?ck=private';
    let failure = new DOMException(secret, 'TimeoutError');
    t.mock.method(globalThis, 'fetch', async () => { throw failure; });
    await view.open();
    assert.match((await view.read()).message, /超时/);
    failure = new TypeError(secret);
    await new Service().resume(id);
    const job = await view.read();
    assert.deepEqual(job.diagnostics.map(entry => entry.code), ['started', 'timeout', 'resumed', 'network']);
    assert(job.diagnostics.filter(entry => entry.task === 'prepare')
        .every(entry => entry.stage === 'fetch' && entry.requests === 1));
    assert.doesNotMatch(JSON.stringify(job), /private|example\.test/);
});

test('a blocklist failure records only safe context, even for an unexpected native error', async t => {
    const view = new Service();
    const {id} = await view.createJob(null, null, [{name: 'Interest'}, {name: 'Blacklist'}]);
    const secret = 'https://example.test/people/private?ck=private';
    let failure = TaskError.annotate(Object.freeze(new TypeError(secret)),
        {stage: 'parse', code: secret, status: secret, page: 1, url: secret});
    t.mock.method(Job.prototype, 'run', async function () {
        this.job.completed = ['interest'];
        this.job.activeTask = '黑名单';
        this.job.progress = [{name: '影/音/书/游/剧', done: true}, {name: '黑名单', completion: 0, total: 1}];
        if (failure) throw failure;
    });
    await view.open();
    const job = await view.read();
    assert.equal(job.state, 'failed');
    assert.match(job.message, /黑名单.*解析/);
    assert.equal(job.progress[0].done, true);
    assert.equal(job.progress[1].completion, 0);
    assert.doesNotMatch(JSON.stringify(job), /private|example\.test/);
    const {time, elapsed, ...diagnostic} = job.diagnostics.at(-1);
    assert(Number.isFinite(time) && elapsed >= 0);
    assert.deepEqual(diagnostic, {task: 'blacklist', stage: 'parse', page: 1, code: 'parse', requests: 0});
    failure = TaskError.annotate(new TaskError('黑名单读取失败。', {status: 503, code: 'http'}),
        {stage: 'fetch', page: 2});
    await view.resume(id);
    const retry = await new Service().read();
    assert.match(retry.message, /黑名单读取失败/);
    assert.deepEqual(retry.diagnostics.slice(0, job.diagnostics.length), job.diagnostics);
    const {time: retryTime, elapsed: retryElapsed, ...http} = retry.diagnostics.at(-1);
    assert(retryTime >= time && retryElapsed >= 0);
    assert.deepEqual(http, {task: 'blacklist', code: 'http', page: 2, stage: 'fetch', status: 503, requests: 0});
    failure = null;
    await view.resume(id);
    const finished = await view.read();
    assert.equal(finished.state, 'completed');
    assert.deepEqual(finished.diagnostics.slice(0, retry.diagnostics.length), retry.diagnostics);
    assert.deepEqual(finished.diagnostics.slice(-2).map(entry => entry.code), ['resumed', 'completed']);
});

test('error diagnostics recognize storage and response failures without copying arbitrary fields', () => {
    const quota = new DOMException('private', 'QuotaExceededError');
    assert.deepEqual(TaskError.diagnostic(TaskError.annotate(quota, {stage: 'save', page: 1})),
        {stage: 'save', page: 1, code: 'quota'});
    assert.deepEqual(TaskError.diagnostic({failures: [quota]}), {code: 'quota'});
    assert.deepEqual(TaskError.diagnostic(new SyntaxError('private')), {code: 'response'});
    assert.deepEqual(TaskError.diagnostic(TaskError.annotate(new Error('private'), {
        stage: 'private', page: 123456789, status: 999, code: 'private', data: 'private'
    })), {code: 'runtime'});
});

test('debug messages are bounded and scrubbed, with a final stop reason and a fresh history per job', async t => {
    const view = new Service();
    view.debug = true;
    await view.createJob(null, null, [{name: 'Blacklist'}]);
    t.mock.method(Job.prototype, 'run', async function () {
        this.job.activeTask = '黑名单';
        this.service.logger.warning('private earlier error');
        for (let i = 0; i < 250; i++) this.service.logger.info('private title ' + i);
        this.service.logger.warning('private response', {url: 'https://example.test/'});
        await this.service.stop();
        await this.service.checkStop(this.job);
    });
    await view.open();
    const job = await view.read();
    assert.equal(job.state, 'stopped');
    assert.equal(job.diagnostics.length, 200);
    assert.equal(job.diagnostics[0].code, 'warning');
    assert.deepEqual(job.diagnostics.slice(-2).map(entry => entry.code), ['warning', 'stopped']);
    assert.doesNotMatch(JSON.stringify(job), /private|example\.test/);
    await view.createJob(null, null, [{name: 'Blacklist'}]);
    assert.equal((await view.read()).diagnostics?.length || 0, 0);
    await view.open();
});

function mockJobStorageAndFetch(t) {
    const db = {
        open() {}, close() {},
        table: () => ({get: async () => undefined}),
        account: {put() {}},
        job: {add: () => 1}
    };
    t.mock.getter(Storage.prototype, 'global', () => db);
    t.mock.getter(Storage.prototype, 'local', () => db);
    t.mock.method(globalThis, 'fetch', async resource => {
        const url = String(resource);
        if (url.endsWith('/mine/')) return {ok: true, status: 200, url: 'https://m.douban.com/people/private/'};
        if (url.includes('/rexxar/api/v2/user/')) return Response.json({id: '987654321', uid: 'private'});
        return new Response('private response');
    });
}

test('task summaries survive noisy logs and replace only the retried task without leaking content', async t => {
    mockJobStorageAndFetch(t);
    const view = new Service();
    view.requestInterval = 0;
    let retry = false;
    const sensitive = {title: 'private', id: 987654321, url: 'https://example.test/?ck=private'};
    const reasons = ['doulistDirectory', 'doulistConflict', 'doulistUnavailable', 'doulistRedirect',
        'doulistMarkup', 'doulistItemInvalid', 'doulistPagination', 'doulistCount'];
    t.mock.method(Status.prototype, 'run', async function () {
        this.stored = this.completion = this.total = 50;
        this.report('statusWebSummary', {...sensitive, reposts: 3, illustrated: 6, skipped: 0});
    });
    t.mock.method(Doulist.prototype, 'run', async function () {
        this.total = 320;
        this.completion = retry ? 320 : 312;
        this.logger.event('doulistOwned', {count: 120, total: 120});
        this.logger.event('doulistFollowing', {count: 200, total: 200});
        if (!retry) {
            for (const code of reasons) {
                this.logger.event(code, {...sensitive, page: 1, list: 5, count: 2, total: 4});
                this.logger.event(code, {page: 3, list: 6});
            }
        }
        for (let list = 1; list <= this.completion; list++) {
            this.logger.event('doulistSaved', {...sensitive, list, page: 2, count: 5});
        }
        this.logger.event('doulistSummary', {...sensitive, completion: this.completion, total: this.total,
            skipped: this.total - this.completion, stored: this.completion * 5});
        if (!retry) throw new TaskError('部分豆列无法确认。', {code: 'doulistIncomplete', ...sensitive});
    });
    t.mock.method(Doumail.prototype, 'run', async function () {
        this.total = this.completion = 260;
        this.messages = 2000;
        this.event('mailTotal');
        // Also displace any failures that survived the first 200 routine lines.
        for (let i = 0; i < 260; i++) this.event('mailWarning', sensitive);
    });
    await view.createJob(null, null, [{name: 'Status'}, {name: 'Doulist'}, {name: 'Doumail'}]);
    await view.open();
    const failed = await view.read();
    assert.equal(failed.state, 'failed');
    assert.equal(failed.diagnostics.length, 200);
    assert(failed.diagnostics.every(entry => entry.task === 'doumail'));
    // Chrome does not preserve object identity across serialization.
    const entries = diagnosticEntries(JSON.parse(JSON.stringify(failed)));
    assert.equal(entries.filter(e => e.code === 'taskCompleted').length, 2);
    assert.equal(entries.find(e => e.code === 'statusWebSummary').illustrated, 6);
    assert.equal(entries.find(e => e.code === 'doulistOwned').count, 120);
    assert.equal(entries.find(e => e.code === 'doulistFollowing').count, 200);
    assert.equal(entries.find(e => e.code === 'doulistSummary').stored, 1560);
    assert.equal(entries.find(e => e.code === 'doulistIncomplete').completion, 312);
    assert.equal(entries.find(e => e.code === 'mailTotal').messages, 2000);
    for (const code of reasons) {
        const events = entries.filter(e => e.code === code);
        assert.equal(events.length, 1);
        assert.equal(events[0].list, 5);
        assert.equal(events[0].page, 1);
        assert(isDiagnosticProblem(events[0]));
    }
    assert(!JSON.stringify(failed.summaries).includes('doulistSaved'));
    assert.doesNotMatch(JSON.stringify(entries) + JSON.stringify(failed.summaries), /private|987654321|https?:/);

    retry = true;
    await view.resume(failed.id);
    const done = await view.read();
    const current = diagnosticEntries(JSON.parse(JSON.stringify(done)));
    assert.equal(done.state, 'completed');
    assert.equal(done.diagnostics.length, 200);
    assert.equal(current.filter(e => e.code === 'taskCompleted').length, 3);
    assert.equal(current.filter(e => e.code === 'doulistSummary').length, 1);
    assert.equal(current.find(e => e.code === 'doulistSummary').stored, 1600);
    assert(current.some(e => e.code === 'doulistSaved' && !isDiagnosticProblem(e)));
    assert(!current.some(e => reasons.includes(e.code) || e.code === 'doulistIncomplete'));
    assert.deepEqual(done.summaries.status, failed.summaries.status);
    assert.deepEqual(done.summaries.doumail, failed.summaries.doumail);
    assert.deepEqual(diagnosticEntries({diagnostics: done.diagnostics}), done.diagnostics);
    assert.deepEqual(diagnosticEntries(), []);
});

test('default logs show progress per task, keep unknown totals safe and capture the last failed batch', async t => {
    mockJobStorageAndFetch(t);
    const view = new Service();
    view.requestInterval = 0;
    await view.createJob(null, null, [{name: 'Interest'}, {name: 'Doumail'}]);
    t.mock.method(Interest.prototype, 'run', async function () {
        this.total = Number.MAX_SAFE_INTEGER + 1;
        for (let i = 0; i < 11; i++) {
            await this.fetch('https://example.douban.com/?secret=private');
            this.step();
        }
    });
    let first;
    t.mock.method(Doumail.prototype, 'run', async function () {
        first = (await view.read()).progress[1];
        this.page = 1;
        this.discovered = this.total = 2;
        this.event('mailList', {count: 2, duplicates: 0, title: 'private'});
        this.event('mailTotal');
        this.conversation = this.batch = 1;
        await this.fetch('https://www.douban.com/j/doumail/loadmore');
        this.messages = 10;
        this.event('mailBatch', {count: 10});
        this.step();
        this.event('mailSaved', {count: 10});
        this.conversation = this.batch = 2;
        this.messages = 14;
        this.event('mailDenied', {status: 200, id: 987654321, contact: 'private'});
        throw new TaskError('无法完整读取会话。', {code: 'mailIncomplete', count: 1, body: 'private'});
    });
    await view.open();
    const job = await view.read();
    assert.equal(job.state, 'failed');
    assert.equal(job.progress[0].total, 0);
    assert.equal(first.total, 0);
    assert.deepEqual(job.progress[1], {
        name: '豆邮', total: 2, completion: 1, discovered: 2, messages: 14,
        page: 1, conversation: 2, batch: 2, done: false
    });
    const log = job.diagnostics;
    assert.deepEqual(log.map(entry => entry.code), [
        'started', 'taskStarted', 'progress', 'taskCompleted', 'taskStarted',
        'mailList', 'mailTotal', 'mailSaved', 'mailDenied', 'mailIncomplete'
    ]);
    assert.deepEqual(log.slice(1, 5).map(entry => entry.task), ['interest', 'interest', 'interest', 'doumail']);
    assert.equal(log[2].requests, 10);
    assert.equal(log[2].completion, 10);
    assert.equal(log[3].requests, 11);
    assert(log[3].elapsed >= 0);
    assert.equal(log.at(-1).messages, 14);
    assert.equal(log.at(-1).count, 1);
    assert.equal(log.at(-1).requests, 1);
    assert.doesNotMatch(JSON.stringify(log), /private|987654321|verification|https?:/);
});

test('detailed logs retain operation, request ordinal and duration without URLs or private mail data', async t => {
    mockJobStorageAndFetch(t);
    const view = new Service();
    view.debug = true;
    view.requestInterval = 0;
    await view.createJob(null, null, [{name: 'Doumail'}]);
    t.mock.method(Doumail.prototype, 'run', async function () {
        this.page = 1;
        await this.fetch('https://www.douban.com/doumail/?ck=private');
        this.discovered = this.total = this.conversation = this.batch = 1;
        await this.fetch('https://www.douban.com/j/doumail/loadmore', {method: 'POST', body: 'private message'});
        this.logger.event('private', {status: 200});
        this.event('mailBatch', {count: 1, note: 'private', target_id: 987654321});
        this.step();
    });
    await view.open();
    const job = await view.read();
    assert.equal(job.state, 'completed');
    const log = job.diagnostics;
    const requests = log.filter(entry => entry.code === 'request');
    assert.deepEqual(requests.map(({operation, method, requests}) => [operation, method, requests]), [
        ['login', 'GET', 1], ['profile', 'GET', 2], ['mailList', 'GET', 3], ['mailHistory', 'POST', 4]
    ]);
    assert(requests.every(entry => entry.status === 200 && entry.elapsed >= 0));
    assert.equal(requests.at(-1).conversation, 1);
    assert.equal(requests.at(-1).page, 1);
    assert.equal(requests.at(-1).batch, 1);
    assert.equal(log.at(-3).code, 'mailBatch');
    assert.equal(log.at(-2).code, 'taskCompleted');
    assert.equal(log.at(-2).requests, 2);
    assert.equal(log.at(-1).code, 'completed');
    assert.equal(log.at(-1).task, 'job');
    assert.equal(log.at(-1).requests, 4);
    assert.doesNotMatch(JSON.stringify(log), /private|987654321|verification|https?:/);
});

test('a collection request is distinct from a profile and a legacy warning records only task counters', async t => {
    mockJobStorageAndFetch(t);
    const view = new Service();
    view.debug = true;
    view.requestInterval = 0;
    await view.createJob(null, null, [{name: 'Interest'}]);
    t.mock.method(Interest.prototype, 'run', async function () {
        this.total = 5;
        this.completion = 3;
        await this.fetch('https://m.douban.com/rexxar/api/v2/user/private/interests?ck=private');
        this.logger.warning('private record', {user: 987654321});
        this.complete();
    });
    await view.open();
    const {diagnostics} = await view.read();
    assert.deepEqual(diagnostics.filter(entry => entry.code === 'request').map(entry => entry.operation),
        ['login', 'profile', 'api']);
    const warning = diagnostics.find(entry => entry.code === 'warning');
    assert.equal(warning.requests, 1);
    assert.equal(warning.completion, 3);
    assert.equal(warning.total, 5);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private|987654321|verification|https?:/);
});

test('mail exception context contains only recognized categories and valid numeric counts', () => {
    for (const code of ['mailError', 'mailRepeated', 'mailEmpty', 'mailFormat', 'mailPagination',
        'mailContact', 'mailMessage', 'mailIncomplete', 'mailDenied', 'mailRate']) {
        const failure = new TaskError('private', {code, messages: 10, total: 50, discovered: 50, id: 12345});
        TaskError.annotate(failure, {
            stage: 'parse', page: 1, batch: 3, conversation: 5, completion: 4, status: 200,
            count: -1, duplicates: NaN, sender: 'private', code: 'private', messages: 'private'
        });
        assert.deepEqual(TaskError.diagnostic(failure), {
            code, stage: 'parse', page: 1, batch: 3, conversation: 5, completion: 4,
            status: 200, messages: 10, total: 50, discovered: 50
        });
    }
});

function storage() {
    const rows = new Map();
    return {
        rows,
        transaction: async (_, __, write) => write(),
        interest: {
            get: async ({subject}) => structuredClone([...rows.values()].find(row => row.subject === subject)),
            put: async row => rows.set(row.id, structuredClone(row)),
            delete: async id => rows.delete(id)
        },
        table: () => ({put: async () => {}})
    };
}

test('pagination uses actual page size and repeated backup updates a rating without duplicates', async () => {
    const db = storage();
    const task = new Interest();
    const starts = [];
    task.init(async resource => {
        const start = Number(new URL(resource).searchParams.get('start'));
        starts.push(start);
        return Response.json({total: 2, interests: [start === 0 ? subject :
            {...subject, id: '567', subject: {id: '456', title: 'Two'}}]});
    }, {}, 1, {cookies: {ck: 'verification'}}, db, {id: 32}, false);
    await task.loadGroup('movie', 'done');
    assert.deepEqual(starts, [0, 1]);
    await task.processInterest({...subject, rating: {value: 5}, id: '678'}, 2, 'movie');
    assert.equal(db.rows.size, 2);
    assert.equal(db.rows.get(678).interest.rating.value, 5);
    assert.equal(db.rows.get(678).history[1].rating.value, 3);
});

test('ID-only interests retain the last subject and expose removal until the source recovers', async () => {
    const db = storage();
    const task = new Interest();
    task.init(async () => {}, {}, 1, {cookies: {ck: 'verification'}}, db, {id: 32}, false);
    await task.processInterest(subject, 1, 'music');
    task.incremental = true;
    const removed = {id: subject.id, subject: {id: '123'}, status: 'done'};
    assert.equal(await task.processInterest(removed, 2, 'music'), true);
    const cached = db.rows.get(456);
    assert.equal(cached.interest.subject.title, 'Example');
    assert.equal(cached.interest.comment, 'Okay');
    assert.equal(cached.interest.rating.value, 3);
    assert.equal(exportInterest(cached).removedBySource, true);
    assert.equal(exportInterest(cached).status, 'done');
    assert.equal(exportInterest(cached).kind, 'album');
    assert.equal(await task.processInterest(removed, 3, 'music'), false);
    assert.equal(await task.processInterest(subject, 4, 'music'), true);
    assert.equal(exportInterest(db.rows.get(456)).removedBySource, undefined);
    const partial = {...subject, subject: {id: '123', rating: {value: 8.5}}};
    await assert.rejects(task.processInterest(partial, 5, 'music'), /不完整/);
    assert.equal(exportInterest(db.rows.get(456)).removedBySource, undefined);
    assert.equal(db.rows.size, 1);
});

test('a missing subject can be identified only by a stable subject ID', async () => {
    const db = storage();
    const task = new Interest();
    task.init(async () => {}, {}, 1, {cookies: {ck: 'verification'}}, db, {id: 32}, false);
    await task.processInterest({id: '456', subject_id: '123', status: 'mark'}, 1, 'book');
    const item = exportInterest(db.rows.get(456));
    assert.equal(item.id, '123');
    assert.equal(item.title, '123');
    assert.equal(item.removedBySource, true);
    await assert.rejects(task.processInterest({id: '456', status: 'mark'}, 2, 'book'), /缺少条目标识/);
    assert.equal(exportInterest({type: 'music', interest: {subject: {id: '123', title: '123'}}}).removedBySource, true);
});

test('repeating interest pages and HTTP failures stop instead of silently skipping records', async () => {
    const task = new Interest();
    task.init(async () => Response.json({total: 100, interests: [subject]}), {}, 1,
        {cookies: {ck: 'verification'}}, storage(), {id: 32}, false);
    await assert.rejects(task.loadGroup('movie', 'done'), /重复/);
    task.fetch = async () => new Response(null, {status: 500});
    await assert.rejects(task.loadGroup('movie', 'done'), /500/);
});

function timeline(total, request) {
    const task = new Status();
    const rows = new Map();
    const versions = [];
    const events = [];
    const db = {
        status: {
            count: () => rows.size,
            get: id => rows.get(id),
            put: row => rows.set(row.id, row)
        },
        table: name => {
            assert.equal(name, 'version');
            return {put: row => versions.push(row)};
        },
        transaction: async (_, __, write) => write()
    };
    task.init(async resource => request(new URL(resource)), {event: (code, data) => events.push({code, ...data})},
        4, {cookies: {ck: 'private-cookie'}}, db, {id: '32', uid: 'private-user', statuses_count: total}, false);
    return {task, rows, versions, events, db};
}

const statusItem = id => ({status: {id: String(id), text: 'private-text', author: {name: 'private-author'},
    create_time: '2026-06-01 09:00:00'}});

test('a broadcast without a valid creation date needs repair even if counts match', async () => {
    const post = statusItem(34);
    post.status.create_time = '2026-02-30 04:00:00';
    const {task, rows, versions} = timeline(1, () => Response.json({items: [post], has_more: false}));
    let checked = false;
    task.scanDesktop = async () => { checked = true; return true; };
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'statusIncomplete');
    assert(checked);
    assert.equal(rows.get(34).status.create_time, '');
    assert.equal(versions.length, 0);
});

test('an API reshare can omit its own caption without losing the quoted post', async () => {
    const post = statusItem(37);
    delete post.status.text;
    post.status.reshared_status = statusItem(36).status;
    const {task, rows} = timeline(1, () => Response.json({items: [post], has_more: false}));
    await task.run();
    assert.equal(rows.size, 1);
    assert.equal(rows.get(37).status.reshared_status.id, '36');
    assert.equal(rows.get(37).status.text, '');
});

test('an empty timeline only completes on the first request when the profile agrees', async () => {
    let calls = 0;
    const {task, versions} = timeline(0, () => {
        assert.equal(++calls, 1);
        return Response.json({items: []});
    });
    await task.run();
    assert.equal(task.completion, 0);
    assert.equal(versions.length, 1);
});

test('a premature end flag still allows all unique broadcasts to be committed in overlapping pages', async () => {
    const ids = Array.from({length: 1234}, (_, i) => 67000100 - i);
    let calls = 0;
    let offset = 0;
    let cursor = '';
    const {task, rows, versions, events} = timeline(String(ids.length), url => {
        assert.equal(url.pathname, '/rexxar/api/v2/status/user_timeline/32');
        assert.equal(url.searchParams.get('max_id'), cursor);
        assert(++calls < 100);
        const batch = ids.slice(Math.max(0, offset - 1), offset + 20);
        offset += 20;
        const next = calls === 1 ? '68000456' : undefined;
        cursor = next || String(batch.at(-1));
        return Response.json({items: batch.map(statusItem), has_more: 0, next_max_id: next});
    });
    await task.run();
    assert.equal(calls, 62);
    assert.equal(task.completion, ids.length);
    assert.equal(task.stored, ids.length);
    assert.deepEqual([...rows.keys()], ids);
    assert.equal(versions.length, 1);
    const lastPage = events.findLast(entry => entry.code === 'statusPage');
    assert.equal(lastPage.count, 14);
    assert.equal(lastPage.duplicates, 1);
    assert.equal(events.at(-1).code, 'statusWebSummary');
    assert.equal(events.at(-1).skipped, 0);
    assert.doesNotMatch(JSON.stringify(events), /private|67000100|68000456|https?:/);
});

test('a stale next cursor is retried once from the last real post ID', async () => {
    const cursors = [];
    const {task, versions} = timeline(2, url => {
        const cursor = url.searchParams.get('max_id');
        cursors.push(cursor);
        assert(cursors.length <= 3);
        if (!cursor) return Response.json({items: [statusItem(8)], next_max_id: '1234'});
        if (cursor === '1234') return Response.json({items: []});
        return Response.json({items: [statusItem(7)], has_more: false});
    });
    await task.run();
    assert.equal(versions.length, 1);
    assert.deepEqual(cursors, ['', '1234', '8']);
    assert.equal(task.completion, 2);
});

test('a repeated broadcast page switches sources without looping, and old rows cannot hide a short scan', async () => {
    let requests = 0;
    const {task, rows, versions} = timeline(2, () => {
        assert(++requests <= 2);
        return Response.json({items: [statusItem(3)], has_more: true, next_max_id: '3'});
    });
    rows.set(1, statusItem(1));
    let fallbacks = 0;
    task.scanDesktop = async () => { fallbacks++; return true; };
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'statusIncomplete');
    assert.equal(fallbacks, 1);
    assert.equal(task.completion, 1);
    assert.equal(task.stored, 2);
    assert.equal(versions.length, 0);
    assert.equal(requests, 2);
});

test('an empty timeline with a positive profile count triggers recovery and cannot claim completion', async () => {
    const {task, versions} = timeline(10, () => Response.json({items: []}));
    let fallback = false;
    task.scanDesktop = async () => { fallback = true; return false; };
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'statusIncomplete');
    assert(fallback);
    assert.equal(task.completion, 0);
    assert.equal(versions.length, 0);
});

test('expanded broadcast text cannot replace a post with a different author', async () => {
    const {task, rows, versions} = timeline(1, url => {
        if (url.pathname.endsWith('/status/37')) {
            return Response.json({id: '37', author: {id: '99', name: 'Other'}, text: 'full text'});
        }
        const truncated = statusItem(37);
        truncated.status.text = 'a'.repeat(140) + '...';
        return Response.json({items: [truncated], has_more: false});
    });
    task.scanDesktop = async () => false;
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'statusIncomplete');
    assert.equal(rows.size, 0);
    assert.equal(versions.length, 0);
});

test('only a committed page advances the saved count, including when fetching expanded text', async () => {
    const {task, versions, db} = timeline(2, url => {
        if (url.pathname.endsWith('/status/37')) return Response.json({id: '37', text: 'full text'});
        const truncated = statusItem(37);
        truncated.status.text = 'a'.repeat(140) + '...';
        return Response.json({items: [truncated, statusItem(36)], has_more: false});
    });
    db.status.put = row => {
        if (row.id === 37) assert.equal(row.status.text, 'full text');
        else throw new DOMException('private database', 'QuotaExceededError');
    };
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'quota');
    assert.equal(task.completion, 0);
    assert.equal(versions.length, 0);
});

test('a direct broadcast detail refusal suspends additional detail requests for this run only', async () => {
    let refused = true;
    let details = 0;
    const {task, events} = timeline(2, url => {
        if (url.pathname.endsWith('/user_timeline/32')) {
            const items = [37, 36].map(statusItem);
            for (const item of items) item.status.text = 'x'.repeat(140) + '...';
            return Response.json({items, has_more: false});
        }
        details++;
        if (refused) return Response.json({code: 403, msg: 'private-denial'}, {status: 403});
        return Response.json({id: url.pathname.split('/').pop(), text: 'full text'});
    });
    task.scanDesktop = async () => false;
    await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'statusIncomplete');
    assert.equal(details, 1);
    assert.equal(events.filter(e => e.code === 'statusDetailDeferred').length, 1);
    assert.doesNotMatch(JSON.stringify(events), /private-|https?:/);
    refused = false;
    await task.run();
    assert.equal(details, 3);
    assert.equal(task.completion, 2);
});

test('a redirected, challenged or rate-limited detail response still stops a broadcast scan', async () => {
    const redirected = new Response('', {status: 403});
    Object.defineProperties(redirected, {url: {value: 'https://accounts.douban.com/login'}, redirected: {value: true}});
    for (const response of [
        redirected, new Response('', {status: 401}), new Response('', {status: 418}),
        new Response('', {status: 403, headers: {'WWW-Authenticate': 'test'}}),
        new Response('', {status: 403, headers: {'X-RateLimit-Remaining': '0'}}),
        new Response('{"err":"\\u9a8c\\u8bc1\\u7801"}', {status: 403}),
        Response.json({error: {code: 429}}, {status: 403}),
        Response.json({code: 403, msg: 'login required'})
    ]) {
        const {task} = timeline(1, () => response);
        await assert.rejects(task.api('37', {}, true), e => TaskError.diagnostic(e).code === 'login');
        assert(!task.detailDeferred);
    }
});

test('broadcast fetch stops on a login or rate limit response without trying other sources', async () => {
    for (const status of [401, 403, 429]) {
        const {task, versions} = timeline(100, () => new Response(null, {status}));
        task.scanDesktop = async () => assert.fail('Unexpected fallback');
        await assert.rejects(task.run(), e => TaskError.diagnostic(e).code === 'login');
        assert.equal(versions.length, 0);
    }
});

const {default: InterestWatch, writeSnapshot} = await import('../extension/services/InterestWatch.js');

test('only completed personal exports can be watched, and snapshots write only on changes', async () => {
    const job = {owner: '42', state: 'completed', completed: ['interest']};
    assert(InterestWatch.eligible(job));
    assert(!InterestWatch.eligible({...job, targetUserId: '99'}));
    assert(!InterestWatch.eligible({...job, state: 'failed'}));
    let written = '';
    let writes = 0;
    const file = {
        async getFile() { return new Blob([written]); },
        async createWritable() {
            let content;
            return {
                async write(data) { content = data; },
                async close() { written = content; ++writes; },
                async abort() {}
            };
        }
    };
    const yes = () => true;
    assert.equal(await writeSnapshot(file, 'first', yes), true);
    assert.equal(await writeSnapshot(file, 'first', yes), false);
    assert.equal(await writeSnapshot(file, 'second', () => false), false);
    assert.equal(written, 'first');
    assert.equal(writes, 1);
});

test('incremental refresh stops on an unchanged page and bounds pages on large updates', async () => {
    const db = storage();
    const task = new Interest();
    let calls = 0;
    task.init(async () => {
        ++calls;
        return Response.json({total: 200, interests: [subject]});
    }, {}, 2, {cookies: {ck: 'verification'}}, db, {id: 32}, false);
    await task.processInterest(subject, 1, 'movie');
    task.incremental = true;
    await task.loadGroup('movie', 'done');
    assert.equal(calls, 1);
    assert.equal(db.rows.get(456).version, 1);
    calls = 0;
    task.fetch = async () => {
        ++calls;
        return Response.json({total: 200, interests: [{...subject, id: calls, subject: {id: calls}}]});
    };
    await assert.rejects(task.loadGroup('movie', 'done'), /完整备份/);
    assert.equal(calls, 3);
});

test('privacy-only updates refresh stored metadata even when text and rating stay the same', async () => {
    for (const [key, from, to] of [
        ['is_private', false, true], ['is_public', true, false],
        ['privacy', 'public', 'private'], ['visibility', 'public', 'contacts']
    ]) {
        const db = storage();
        const task = new Interest();
        task.init(async () => {}, {}, 1, {}, db, {id: 32}, false);
        await task.processInterest({...subject, [key]: from}, 1, 'movie');
        task.incremental = true;
        assert(await task.processInterest({...subject, [key]: to}, 2, 'movie'));
        assert.equal(db.rows.get(456).interest[key], to);
        assert.equal(db.rows.get(456).history[1][key], from);
    }
});

test('recent marks pick up a new cover without losing it on a partial update', async () => {
    const db = storage();
    const task = new Interest();
    task.init(async () => {}, {}, 1, {}, db, {id: 32}, false);
    await task.processInterest(subject, 1, 'game');
    task.incremental = true;
    const path = 'https://img1.doubanio.com/view/game/box.jpg';
    const mark = suffix => ({...subject, subject: {...subject.subject, cover: {url: path + suffix}}});
    assert(await task.processInterest(mark('?ck=first'), 2, 'game'));
    assert.equal(await task.processInterest(mark('?ck=second'), 3, 'game'), false);
    assert.equal(await task.processInterest(subject, 4, 'game'), false);
    assert(await task.processInterest({...subject, status: 'doing'}, 5, 'game'));
    assert.equal(exportInterest(db.rows.get(456)).image, path);
    assert.deepEqual(Object.keys(db.rows.get(456).history), ['2']);
});

test('manual refresh cannot replace a changed or unfinished job', async () => {
    const service = new Service();
    const current = {id: 'prior', owner: '42', state: 'completed', tasks: ['interest'], completed: ['interest']};
    await service.save(current);
    const runs = [];
    service.execute = async job => runs.push(job);
    await assert.rejects(service.refreshRecent(), /当前任务已变化/);
    await assert.rejects(service.refreshRecent({...current, owner: '999'}), /当前任务已变化/);
    for (const state of ['queued', 'running', 'interrupted', 'stopped', 'failed']) {
        await service.save({...current, state});
        await assert.rejects(service.refreshRecent(current), /当前任务已变化/);
    }
    await service.save(current);
    await service.refreshRecent(current);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].owner, current.owner);
    assert.deepEqual(runs[0].tasks, ['interest']);
    assert.equal(runs[0].incremental, true);
    assert.notEqual(runs[0].id, current.id);
    await session.remove('backupJob');
});

test('only the selected upload task can post to the cloud and image reads are anonymous', async t => {
    const service = new Service();
    service.requestInterval = 0;
    const job = {id: 'file-job', tasks: ['files']};
    const seen = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        seen.push(init);
        return new Response(null, {status: 200});
    });
    const cdn = 'https://img.example.doubanio.com/view/photo.jpg';
    const upload = 'https://api.cloudinary.com/v1_1/demo/image/upload';
    const post = {method: 'POST', headers: {Authorization: 'private'}};
    await service.fetch(job, cdn);
    await service.fetch(job, upload, post);
    await assert.rejects(service.fetch(job, cdn, post), /不支持/);
    await assert.rejects(service.fetch({...job, tasks: ['interest']}, upload, post), /不支持/);
    await assert.rejects(service.fetch(job, 'https://doubanio.com.invalid/photo.jpg'), /不支持/);
    await assert.rejects(service.fetch(job, 'https://www.douban.com/', post, 'old-session'), /登录状态/);
    assert.equal(seen.length, 2);
    for (const init of seen) {
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert(!init.headers.has('Authorization'));
    }
});

test('refresh stops on a session switch before any collection request', async () => {
    const view = new Service();
    view.requestInterval = 0;
    const state = {id: 'initial', owner: '42', state: 'completed', completed: ['interest']};
    await view.save(state);
    const previous = globalThis.fetch;
    let calls = 0;
    try {
        globalThis.fetch = async () => {
            ++calls;
            if (calls === 1) return {ok: true, url: 'https://m.douban.com/people/123/'};
            if (calls === 2) return Response.json({id: '123', uid: 'other', name: 'Demo'});
            throw new Error('unexpected request');
        };
        await assert.rejects(view.refresh(state), /登录账号已变化/);
        assert.equal(calls, 2);
        await assert.rejects(view.refresh(state), /当前任务已变化/);
        assert.equal(calls, 2);
    } finally {
        globalThis.fetch = previous;
    }
});
