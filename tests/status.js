// Exercise the mobile timeline and desktop fallback together, with the real
// service, progress panel and IndexedDB on the temporary browser origin.
import Service from '/service.js';
import Storage from '/storage.js';
import Status from '/tasks/status.js';
import TaskError from '/services/TaskError.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const user = {id: '42', uid: 'demo', name: 'Demo', statuses_count: 4};
const apiRow = id => ({status: {id: String(id), author: user, text: 'private-api'}});
const post = (id, extra = '') => '<div class="status-item" data-sid="' + id + '">' +
    '<div class="status-saying"><blockquote><p>private-web</p></blockquote></div>' +
    '<span class="created_at" title="2026-10-11 10:00:00"></span>' + extra + '</div>';
const stream = rows => '<div class="stream-items">' + rows + '</div>';
const next = '<div class="paginator"><span class="next"><a href="?p=2&amp;ck=private-link">下一页</a></span></div>';
const first = stream(post(99000004) + post(99000003)) + next;
const second = post(99000002, '<div class="status-real-wrapper">' + post(99000001) + '</div>');

async function checkRetry() {
    const service = await Service.getInstance();
    const previous = window.fetch;
    const {requestInterval, debug} = service;
    const db = new Storage(42).local;
    const versions = db.table('version');
    let retry = false;
    let inboxes = 0;
    const cursors = [];
    const pages = [];
    window.fetch = async (resource, init) => {
        const url = new URL(resource, location.href);
        if (url.origin === location.origin || url.pathname === '/mine/') return previous(resource, init);
        check(init.credentials === 'include', 'Missing authenticated timeline request');
        if (url.origin === 'https://m.douban.com') {
            if (url.pathname === '/rexxar/api/v2/user/42') return Response.json(user);
            check(url.pathname === '/rexxar/api/v2/status/user_timeline/42', 'Unexpected status API');
            const cursor = url.searchParams.get('max_id');
            cursors.push(cursor);
            check(cursors.length <= 4 && cursor === (cursors.length % 2 ? '' : '99000003'),
                'Repeated or incorrect timeline cursor');
            // The profile contradicts the early end marker. Probe the next page.
            return Response.json({items: cursor ? [] : [apiRow(99000004), apiRow(99000003)], has_more: false});
        }
        check(url.origin === 'https://www.douban.com', 'Untrusted timeline request');
        if (url.pathname === '/doumail/') {
            inboxes++;
            return new Response('<div class="doumail-list"><ul></ul></div>');
        }
        const page = pages.length % 2 + 1;
        check(pages.length < 4 && url.pathname === '/people/demo/statuses' && url.search === '?p=' + page,
            'Unexpected desktop timeline request or forwarded query');
        pages.push(page);
        const html = page === 1 ? first : stream(second + (retry ? post(99000001) : ''));
        const response = new Response(html);
        Object.defineProperty(response, 'url', {value: url.href});
        return response;
    };
    function noLeaks(job) {
        const state = JSON.stringify(job) + document.querySelector('[name="service"]').textContent;
        check(!/private-|fake-verification|9900000\d|https?:/.test(state), 'Private status data in progress or diagnostics');
    }
    try {
        service.requestInterval = 0;
        service.debug = true;
        // An older local record must neither be deleted nor mask a short run.
        await db.status.put({id: 99000000, ...apiRow(99000000)});
        await service.createJob(null, null, [{name: 'Status'}, {name: 'Doumail'}]);
        await service.open();
        const failed = await service.read();
        const progress = failed.progress[0];
        check(failed.state === 'failed' && !progress.done && progress.completion === 3 && progress.total === 4
            && progress.stored === 4 && failed.diagnostics.some(entry => entry.code === 'statusIncomplete'),
            'A short timeline was marked complete, or its saved count was incorrect');
        check(!await versions.get('status') && await db.status.count() === 4 && !await db.status.get(99000001),
            'Partial timeline advanced the version or treated an embedded post as a separate entry');
        check(inboxes === 1 && failed.completed.join() === 'doumail', 'Short timeline prevented backing up the inbox');
        const panel = document.querySelector('.job').textContent;
        check(panel.includes('本次保存 3 条') && panel.includes('主页显示 4 条') && panel.includes('本地共 4 条'),
            'Status progress did not distinguish saved, expected and local counts');
        noLeaks(failed);

        retry = true;
        await service.resume(failed.id);
        const done = await service.read();
        check(done.state === 'completed' && done.progress[0].done && done.progress[0].completion === 4
            && done.progress[0].stored === 5 && await versions.get('status') && await db.status.count() === 5,
            'Retry did not recover the full timeline');
        check(inboxes === 1 && pages.join() === '1,2,1,2' && cursors.length === 4, 'Wrong retry scope or pagination');
        const api = await db.status.get(99000003);
        check(api.status.text === 'private-api' && api.version === (await versions.get('status')).version &&
            !(await db.status.get(99000001)).version, 'Desktop summary replaced or acquired the API version');
        const restored = (await db.status.get(99000001)).status;
        check(restored.text === 'private-web' && restored.create_time === '2026-10-11 10:00:00'
            && restored.author.uid === user.uid && restored.sharing_url.endsWith('/status/99000001/'),
            'Recovered post lacks the fields needed for browsing or Excel export');
        noLeaks(done);
    } finally {
        window.fetch = previous;
        service.requestInterval = requestInterval;
        service.debug = debug;
        await db.status.bulkDelete([99000000, 99000001, 99000002, 99000003, 99000004]);
        await versions.delete('status');
        db.close();
    }
}

async function checkDesktopFailure(page, code) {
    const db = new Storage(97).local;
    let calls = 0;
    try {
        const task = new Status();
        task.init(async resource => {
            const url = new URL(resource);
            check(++calls <= 3, 'Timeline kept requesting a repeated page');
            if (calls === 1) return Response.json({items: []});
            check(url.search === '?p=' + (calls - 1), 'Unexpected cursor on an empty mobile timeline');
            return new Response(calls === 2 ? first : page);
        }, null, 2, {cookies: {ck: 'private-cookie'}}, db, user, false);
        let failure;
        try {
            await task.run();
        } catch (error) {
            failure = TaskError.diagnostic(error);
        }
        check(calls === 3 && failure?.code === code && task.completion === 2 && await db.status.count() === 2
            && !await db.table('version').get('status'), 'Unreliable desktop page accepted for ' + code);
    } finally {
        // This synthetic account is not listed in the global backup database.
        await db.delete();
    }
}

async function checkUnreadablePosts() {
    const db = new Storage(97).local;
    const original = {id: 31, ...apiRow(31), version: 1};
    const versions = db.table('version');
    try {
        await versions.put({table: 'status', version: 1});
        await db.status.put(original);
        const desktop = stream(post(32));
        for (const patch of [
            {text: undefined, author: undefined},
            {deleted: true}, {hidden: true}, {is_deleted: true}, {is_hidden: true}, {text: 27}, {images: [{}]},
            {parent_status: {id: '45'}}, {reshared_status: {hidden: true}},
            {text: 'x'.repeat(140) + '...'}
        ]) {
            const item = {status: {...original.status, ...patch}};
            const task = new Status();
            task.init(async resource => {
                const url = new URL(resource);
                if (url.hostname === 'www.douban.com') return new Response(desktop);
                if (url.pathname.endsWith('/status/31')) return Response.json({id: '31', text: ''});
                return Response.json({items: [item], has_more: false});
            }, null, 2, {cookies: {ck: 'fixture'}}, db, {...user, statuses_count: 1}, false);
            let code;
            try {
                await task.run();
            } catch (error) {
                code = TaskError.diagnostic(error).code;
            }
            const old = await db.status.get(31);
            check(code === 'statusIncomplete' && old.version === 1 && old.status.text === original.status.text &&
                (await versions.get('status')).version === 1, 'An unreadable post replaced the saved copy or counted as complete');
        }
        // A valid desktop replacement can repair a stub from an older build.
        await db.status.put({id: 31, status: {id: '31'}});
        const task = new Status();
        task.init(async resource => {
            if (new URL(resource).hostname === 'www.douban.com') return new Response(stream(post(31)));
            return Response.json({items: [{status: {id: '31'}}], has_more: false});
        }, null, 3, {cookies: {ck: 'fixture'}}, db, {...user, statuses_count: 1}, false);
        await task.run();
        check((await db.status.get(31)).status.text === 'private-web' && task.completion === 1,
            'A prior stub blocked recovery of the visible post');
    } finally {
        await db.delete();
    }
}

export async function checkStatus() {
    await checkUnreadablePosts();
    await checkDesktopFailure(first, 'statusIncomplete');
    await checkDesktopFailure('<input type="password">', 'login');
    await checkRetry();
}
