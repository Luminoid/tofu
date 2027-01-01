// Real job runner, mocked requests. A retry should only revisit unresolved tasks.
import Service from '/service.js';
import Storage from '/storage.js';
import Note from '/tasks/note.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

async function checkDiary() {
    const task = new Note();
    const note = {id: '18', title: 'Journal', update_time: '2026-08-02', url: 'https://www.douban.com/note/18/'};
    let saved = {id: 18, version: 1, note: {...note, fulltext: ' '}};
    const db = {
        note: {get: async () => structuredClone(saved), put: async row => { saved = row; }},
        table: () => ({put: async () => {}})
    };
    let body = '<p>Diary body</p>';
    task.init(async url => url === note.url ? new Response('<div id="link-report"><article><div class="note">' +
        body + '</div></article></div>') : Response.json({total: 1, notes: [note]}),
    {}, 2, {cookies: {ck: 'fixture'}}, db, {id: 42, notes_count: 1}, false);
    await task.run();
    check(saved.note.fulltext === body, 'Empty cached diary was not repaired');
    note.update_time = '2026-08-03';
    body = ' ';
    let failed = false;
    try { await task.run(); } catch (error) { failed = error.message.includes('日记正文'); }
    check(failed && saved.note.fulltext === '<p>Diary body</p>', 'A blank response overwrote the saved diary');
}

export async function checkCoverage() {
    await checkDiary();
    const service = await Service.getInstance();
    const previous = window.fetch;
    const {requestInterval} = service;
    const db = new Storage(42).local;
    const versions = db.table('version');
    const visited = [];
    let retry = false;
    let restricted = false;
    window.fetch = async (resource, init) => {
        const url = new URL(resource, location.href);
        if (url.origin === location.origin || url.pathname === '/mine/') return previous(resource, init);
        if (url.pathname.endsWith('/user/42')) return Response.json({id: '42', uid: 'demo', name: 'Demo',
            owned_doulist_count: 0, following_doulist_count: 0});
        if (url.pathname.endsWith('/annotations')) {
            visited.push('notes');
            if (restricted) return new Response('', {status: 418});
            return Response.json({total: 0, collections: []});
        }
        if (url.pathname === '/people/demo/annotation/') return new Response(retry ? '还没有写过读书笔记' : '<div>private-text</div>');
        if (url.pathname.endsWith('_doulists')) {
            visited.push(url.pathname.split('/').pop());
            return Response.json({total: 0, doulists: []});
        }
        if (url.pathname === '/doumail/') {
            visited.push('mail');
            return new Response('<div class="doumail-list"><ul></ul></div>');
        }
        throw new Error('Unexpected mixed backup request');
    };
    try {
        service.requestInterval = 0;
        await versions.put({table: 'annotation', version: 1});
        const tasks = [{name: 'Annotation'}, {name: 'Doumail'}, {name: 'Doulist'}];
        await service.createJob(null, null, tasks);
        await service.open();
        const failed = await service.read();
        check(failed.state === 'failed' && failed.completed.join() === 'doulist,doumail' &&
            visited.join() === 'notes,owned_doulists,following_doulists,mail', 'One partial task stranded the remaining backup');
        check((await versions.get('annotation')).pending && failed.diagnostics.some(d => d.code === 'annotationIncomplete') &&
            !JSON.stringify(failed).includes('private-'), 'Partial metadata or diagnostics unsafe');
        retry = true;
        await service.resume(failed.id);
        const confirmed = await versions.get('annotation');
        check((await service.read()).state === 'completed' && !confirmed.pending &&
            confirmed.version > 0 && confirmed.verifiedMergeVersion === confirmed.version &&
            visited.length === 5 && visited.at(-1) === 'notes', 'Retry repeated completed tasks or left a pending version');

        retry = false;
        await service.createJob(null, null, [...tasks, {name: 'Files'}]);
        await service.open();
        const blocked = await service.read();
        check(blocked.state === 'failed' && !Service.canResume(blocked) && visited.length === 6 &&
            blocked.diagnostics.at(-1).code === 'annotationIncomplete', 'An incomplete source allowed a write job to advance');
        restricted = true;
        await service.createJob(null, null, tasks);
        await service.open();
        const login = await service.read();
        check(login.state === 'failed' && visited.length === 7 && login.diagnostics.at(-1).code === 'login',
            'A verification page did not stop all requests');
        await checkListQueue(service, db, previous);
    } finally {
        db.close();
        service.requestInterval = requestInterval;
        window.fetch = previous;
    }
}

async function checkListQueue(service, db, previous) {
    const tasks = [{name: 'Doulist'}, {name: 'Doumail'}, {name: 'Board'}];
    const debug = service.debug;
    let landing = 'www.douban.com/people/another/doulists/all';
    let directory = '<div class="article">暂无豆列</div>';
    let mailbox = 0, board = 0;
    window.fetch = async (resource, init) => {
        const url = new URL(resource, location.href);
        if (url.origin === location.origin || url.pathname === '/mine/' || url.pathname.endsWith('/user/42')) {
            return previous(resource, init);
        }
        if (url.pathname.endsWith('_doulists')) return Response.json({total: 0, doulists: []});
        if (url.pathname === '/people/demo/doulists') {
            const response = new Response(directory);
            return Object.defineProperties(response, {
                redirected: {value: true}, url: {value: 'https://' + landing + '?ck=private-query'}
            });
        }
        if (url.pathname === '/people/demo/doulists/collect') return new Response('<div class="article">暂无豆列</div>');
        if (url.pathname === '/doulist/8000/') return new Response('<div class="doulist-item" id="9000">已被作者删除</div>');
        if (url.pathname === '/doulist/8001/') return new Response('<div class="doulist-item">private-invalid-row</div>');
        if (url.pathname === '/doumail/') {
            mailbox++;
            return new Response('<nav><a href="/doumail/system/">通知</a></nav><div class="doumail-list"><ul></ul></div>');
        }
        if (url.pathname === '/doumail/system/') {
            return new Response('<div class="system-message" data-id="101">' +
                '<time>2025-12-31 12:00</time><p class="content">private-system-text</p></div>');
        }
        if (url.pathname === '/people/42/board') {
            board++;
            return new Response('<div id="comments"><div><img></div><div class="comment-item" data-cid="301">' +
                '<a href="/people/demo/">Demo</a>    private-board-text<span class="pl">2025-01-01 12:00</span></div></div>');
        }
        throw new Error('Unexpected queue request');
    };
    try {
        service.debug = true;
        await service.createJob(null, null, tasks);
        await service.open();
        const partial = await service.read();
        check(partial.state === 'failed' && partial.completed.join() === 'doumail,board' && !partial.progress[0].total &&
            partial.diagnostics.some(d => d.code === 'doulistIncomplete') && !partial.diagnostics.some(d => d.code === 'login'),
            'A non-authentication redirect blocked independent backups or gave a false total');
        check(await db.doumail.where({contact: 0}).count() === 1 && await db.board.get(301) &&
            partial.diagnostics.some(d => d.code === 'mailSystemFound'), 'System mail or board was not actually saved');
        check(!/private-|https?:/.test(JSON.stringify(partial)), 'Redirect or message contents leaked');
        await checkSummaryLog(service, partial);
        landing = 'www.douban.com/people/42/doulists/all';
        await service.resume(partial.id);
        const completed = await service.read();
        check(completed.state === 'completed' && mailbox === 1 && board === 1,
            'Retry failed to accept a matching profile alias or repeated successful tasks');
        landing = 'accounts.douban.com/passport/login';
        await service.createJob(null, null, tasks);
        await service.open();
        const blocked = await service.read();
        check(blocked.state === 'failed' && blocked.diagnostics.at(-1).code === 'login' && mailbox === 1 && board === 1 &&
            blocked.diagnostics.some(d => d.code === 'verificationRedirect' && d.operation === 'doulistIndex') &&
            !JSON.stringify(blocked).includes('private-'), 'An actual sign-in redirect was ignored or exposed');

        landing = 'www.douban.com/people/42/doulists/all';
        directory = '<div class="article"><h2>创建的豆列 (3)</h2><a href="/doulist/8000/">private-title</a>' +
            '<a href="/doulist/8001/">private-other</a></div>';
        await service.createJob(null, null, [{name: 'Doulist'}]);
        await service.open();
        const lists = await service.read();
        const logs = document.querySelector('.logs').textContent;
        check(lists.state === 'failed' && logs.includes('已保存 1 / 3 个豆列') && logs.includes('目录缺少 1 个豆列') &&
            logs.includes('读取或核对失败 1 个豆列') && logs.includes('累计读到 1 个条目') &&
            logs.includes('其中 1 个条目暂不可见') && logs.includes('第 2 个豆列 · 第 1 页') &&
            !/private-|https?:|8000|8001|9000/.test(logs), 'Per-list diagnostics were ambiguous or exposed content');
        service.debug = false;
        await service.resume(lists.id);
        const retried = await service.read();
        check(retried.diagnostics.filter(entry => entry.code === 'doulistPage').length === 1 &&
            retried.diagnostics.filter(entry => entry.code === 'doulistSaved').length === 2,
            'Disabling debug did not suppress per-page logs or removed the list outcome');
    } finally {
        service.debug = debug;
        await db.doulist.delete(8000);
        await db.doulistItem.delete(9000);
        await db.doumail.where({contact: 0}).delete();
        await db.doumailContact.delete(0);
        await db.board.delete(301);
    }
}

async function checkSummaryLog(service, partial) {
    // Recreate a later, noisy task while retaining the actual earlier summaries.
    const logs = document.querySelector('.logs');
    const filter = document.querySelector('#problems-only');
    const before = logs.textContent;
    check(before.split('未能读完豆列').length === 2, 'A visible task outcome was duplicated');
    const diagnostics = Array.from({length: 200}, (_, index) =>
        ({code: 'info', task: 'board', time: Date.now() + index}));
    await service.save({...partial, diagnostics});
    let copied;
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => { copied = text; }}});
    try {
        document.querySelector('#copy-log').click();
        check(copied === logs.textContent && copied.includes('未能读完豆列') && copied.includes('已找到系统豆邮') &&
            copied.includes('创建的豆列') && copied.includes('收藏的豆列') && !/private-|https?:/.test(copied),
            'Copied log lost earlier task results or disclosed private data');
        filter.click();
        document.querySelector('#copy-log').click();
        check(copied === logs.textContent && copied.includes('未能读完豆列') && !copied.includes('已找到系统豆邮') &&
            !copied.includes('操作完成'), 'Summary filtering did not match the copied log');
    } finally {
        delete navigator.clipboard;
        if (filter.checked) filter.click();
        await service.save(partial);
    }
}
