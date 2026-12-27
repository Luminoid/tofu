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
const apiRow = id => ({status: {id: String(id), author: user, text: 'private-api', create_time: '2026-10-11 10:00:00'}});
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

async function checkDeferredDetails() {
    const service = await Service.getInstance();
    const original = window.fetch;
    const {requestInterval, debug} = service;
    const db = new Storage(42).local;
    const versions = db.table('version');
    const ids = Array.from({length: 62}, (_, i) => 98100000 + i);
    const missing = ids[40];
    const later = ids[60];
    const old = id => ({id, fromWeb: true, ...apiRow(id)});
    const deny = () => new Response('private-denial', {status: 403});
    async function scan({gaps = [missing], reply = deny, write = false, total = ids.length, webDenied = false} = {}) {
        let details = 0, inboxes = 0;
        const pages = [];
        window.fetch = async (resource, init) => {
            const url = new URL(resource, location.href);
            if (url.origin === location.origin || url.pathname === '/mine/') return original(resource, init);
            if (url.pathname.endsWith('/user/42')) return Response.json({...user, statuses_count: total});
            if (url.pathname.endsWith('/user_timeline/42')) {
                return Response.json({items: url.searchParams.get('max_id') ? [] : ids.slice(0, 10).map(apiRow)});
            }
            if (url.pathname.startsWith('/rexxar/api/v2/status/')) {
                details++;
                return reply(Number(url.pathname.split('/').pop()));
            }
            if (url.pathname === '/doumail/') {
                inboxes++;
                return new Response('<div class="doumail-list"><ul></ul></div>');
            }
            const page = Number(url.searchParams.get('p'));
            check(url.pathname === '/people/demo/statuses' && page === pages.length + 1 && page <= 4,
                'Unexpected timeline page');
            pages.push(page);
            if (webDenied && page === 3) return deny();
            const batch = ids.slice((page - 1) * 20, page * 20).map(id =>
                gaps.includes(id) ? '<div class="status-item" data-sid="' + id + '"></div>' : post(id));
            return new Response(stream(batch.join('')) + (page < 4 ? next.replace('?p=2', '?p=' + (page + 1)) : ''));
        };
        await service.createJob(null, null, [{name: 'Status'}, {name: write ? 'Files' : 'Doumail'}]);
        await service.open();
        const job = await service.read();
        check(!/private-|981000\d\d|https?:/.test(JSON.stringify(job)), 'Detail warning exposed a response, link or identifier');
        return {job, details, inboxes, pages};
    }
    try {
        service.requestInterval = 0;
        service.debug = true;
        await db.status.bulkPut([old(missing), old(later)]);
        await versions.put({table: 'status', version: 1});
        const partial = await scan();
        const progress = partial.job.progress[0];
        check(partial.details === 1 && partial.pages.join() === '1,2,3,4' && partial.inboxes === 1 &&
            partial.job.state === 'completed' && progress.done && progress.skipped === 1 &&
            progress.completion === 61 && progress.stored === 62 && progress.total === 62,
            'A single denial stranded later pages, counted an old post or failed the backup');
        check((await versions.get('status')).pending && (await db.status.get(missing)).status.text === 'private-api' &&
            !(await db.status.get(later)).webChecked, 'Incomplete scan authorized uploads or lost retryable data');
        check(partial.job.diagnostics.some(d => d.code === 'statusDetailDeferred' && d.status === 403 && d.page === 3) &&
            partial.job.diagnostics.some(d => d.code === 'statusPartial' && d.skipped === 1) &&
            partial.job.message.includes('1 条待核对') &&
            document.querySelector('.job').textContent.includes('本次保存 61 条，1 条待核对'),
            'Missing one-post warning in the task, progress panel or diagnostics');

        const two = await scan({gaps: [missing, missing + 1]});
        check(two.details === 1 && two.job.state === 'failed' && two.inboxes === 1 &&
            two.job.completed.join() === 'doumail' && two.job.progress[0].completion === 60,
            'A second missing post was silently accepted or prevented inbox backup');
        const short = await scan({total: 63});
        check(short.job.state === 'failed' && short.inboxes === 1, 'One known gap masked a short timeline');
        const write = await scan({write: true});
        check(write.job.state === 'failed' && !write.job.completed.length &&
            write.job.diagnostics.at(-1).code === 'statusIncomplete', 'A gap allowed an upload job to advance');

        const blocked = await scan({webDenied: true});
        check(blocked.details === 0 && blocked.inboxes === 0 && blocked.job.diagnostics.at(-1).code === 'login',
            'A timeline denial was mistaken for an optional detail failure');
        for (const reply of [
            () => new Response('<input type="password">', {status: 403}),
            () => Response.json({error: {message: '请先登录'}}, {status: 403}),
            () => new Response('', {status: 403, headers: {'Retry-After': '30'}}),
            () => new Response('', {status: 429})
        ]) {
            const blocked = await scan({reply});
            check(blocked.job.state === 'failed' && !blocked.inboxes && blocked.pages.length === 3 &&
                blocked.job.diagnostics.at(-1).code === 'login', 'A session challenge or request limit was ignored');
        }
        const retry = await scan({reply: id => Response.json(apiRow(id))});
        check(retry.details === 2 && retry.job.state === 'completed' && !retry.job.progress[0].skipped &&
            retry.job.progress[0].completion === ids.length && !(await versions.get('status')).pending &&
            (await db.status.get(later)).webChecked, 'A later backup did not retry deferred details');
    } finally {
        window.fetch = original;
        service.requestInterval = requestInterval;
        service.debug = debug;
        await db.status.bulkDelete(ids);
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

export async function checkBroadcastRecovery() {
    const db = new Storage(97).local;
    const versions = db.table('version');
    const run = async (version, posts, items = []) => {
        const task = new Status();
        task.init(async resource => {
            const url = new URL(resource);
            if (url.hostname === 'www.douban.com') return new Response(stream(posts));
            return Response.json({items, has_more: false});
        }, null, version, {cookies: {ck: 'fixture'}}, db, {...user, statuses_count: 1}, false);
        await task.run();
        return task;
    };
    const cdn = 'https://img.doubanio.com/view/status/';
    const picture = '<div class="status-images">' +
        '<a href="' + cdn + 'full.jpg?ck=private-value"><img data-src="' + cdn + 'thumb.jpg" src="data:,"></a>' +
        '<a style="background-image:url(//img.doubanio.com/view/status/tile.webp?ck=private-value)"></a>' +
        '<img src="https://img.doubanio.com.invalid/foreign.png" data-original="' + cdn + 'third.png">' +
        '<img src="https://external.invalid/private-pixel.png"></div>';
    const actions = '<div class="actions"><span class="created_at"><a href="/people/demo/status/41/" ' +
        'title="2025-06-02 10:30:12">昨天</a></span></div>';
    const quote = '<div class="status-real-wrapper"><div class="status-item" data-sid="55">' +
        '<a class="lnk-people" href="/people/quoted/">Quoted</a><span class="time">2020-01-01 00:00:00</span>' +
        '<div class="status-saying">quoted text</div>' + picture + '</div></div>';
    try {
        const repost = '<div class="status-item">' + quote + actions + '</div>';
        const task = await run(1, repost);
        const saved = (await db.status.get(41)).status;
        const nested = saved.reshared_status;
        check(task.completion === 1 && await db.status.count() === 1 && saved.id === '41' &&
            saved.create_time === '2025-06-02 10:30:12' && saved.text === '' && !saved.images.length,
            'A repost without a caption was lost or used the embedded identity, time or photos');
        check(nested.id === '55' && nested.author.name === 'Quoted' && nested.text === 'quoted text' &&
            nested.create_time === '2020-01-01 00:00:00' && nested.images.length === 3 &&
            nested.images[0].normal.url === cdn + 'thumb.jpg' && nested.images[0].large.url === cdn + 'full.jpg' &&
            nested.images[1].normal.url === cdn + 'tile.webp' && nested.images[2].large.url === cdn + 'third.png' &&
            !/private-|invalid/.test(JSON.stringify(nested)), 'Missing or unsafe quoted post fields');
        await run(1, repost.replace(picture, '').replace('2020-01-01 00:00:00', '昨天'));
        const retained = (await db.status.get(41)).status.reshared_status;
        check(retained.images.length === 3 && retained.create_time === nested.create_time,
            'A shorter preview erased previously saved quoted content');

        const photoOnly = '<div class="status-item" data-sid="42" data-time="1704067200">' + picture + '</div>';
        await run(2, photoOnly);
        const photo = (await db.status.get(42)).status;
        check(photo.images.length === 3 && photo.create_time === '2024-01-01 08:00:00', 'Lost an image-only post');
        await run(2, photoOnly.replace('href="' + cdn + 'full.jpg?ck=private-value"', ''));
        check((await db.status.get(42)).status.images[0].large.url === cdn + 'full.jpg',
            'An equally sized thumbnail gallery overwrote the full-size link');
        await run(3, '<div class="status-item" data-sid="42"><a href="/gallery/topic/9/?ck=private">topic</a>' +
            '<div class="status-content">summary</div><span class="time">昨天</span></div>');
        const updated = (await db.status.get(42)).status;
        check(updated.images.length === 3 && updated.create_time === photo.create_time &&
            updated.topic?.url === 'https://www.douban.com/gallery/topic/9/', 'A partial preview erased details');

        const missing = '<div class="status-item" data-sid="43"><div class="status-saying">saved</div>' +
            '<div class="actions"><span class="time" title="1234567890">昨天</span></div>' + quote + '</div>';
        let failure;
        try {
            await run(4, missing);
        } catch (error) {
            failure = TaskError.diagnostic(error);
        }
        check(failure?.code === 'statusIncomplete' && (await versions.get('status')).version === 3 &&
            (await db.status.get(43)).status.create_time === '', 'Missing time was fabricated or reported as complete');
        const api = apiRow(43);
        delete api.status.create_time;
        const retry = await run(5, post(43), [api]);
        const repaired = await db.status.get(43);
        check(retry.completion === 1 && repaired.status.text === 'private-api' &&
            repaired.status.create_time === '2026-10-11 10:00:00' && (await versions.get('status')).version === 5,
            'A partial API row could not use the desktop date while keeping its original text');

        await run(6, '<div class="status-item" data-sid="44">' +
            '<div class="status-real-wrapper"><p>short quote</p><div data-lazy-src="' + cdn + 'one.jpg"></div></div>' +
            '<a title="2024-08-21 10:00"><span class="created-at">昨天</span></a></div>');
        const summary = (await db.status.get(44)).status;
        check(summary.create_time === '2024-08-21 10:00' && summary.reshared_status.text === 'short quote' &&
            !summary.reshared_status.author.name && summary.reshared_status.images[0].large.url === cdn + 'one.jpg',
            'A compact quote lost its text or image, or inherited the account name');
    } finally {
        await db.delete();
    }
}

async function checkDetailRepair() {
    const db = new Storage(97).local;
    const versions = db.table('version');
    const small = 'https://img.doubanio.com/view/status/small/public/cover.jpg';
    const original = 'https://img.doubanio.com/view/status/raw/public/gallery.jpg';
    const image = url => ({normal: {url}, large: {url}});
    const card = '<div class="card"><div class="title"><a href="/subject/23/">Title</a></div>' +
        '<span class="time">2020-01-01 00:00:00</span><img src="' + small + '"></div>';
    const gallery = '<div class="status-images"><img data-src="data:,"></div>';
    const old = id => ({id, fromWeb: true, status: {...apiRow(id).status, create_time: '2020-01-01 00:00:00'}});
    const lookup = [];
    const events = [];
    const run = async (version, markup, replies, total) => {
        const task = new Status();
        task.init(async resource => {
            const url = new URL(resource);
            if (url.hostname === 'www.douban.com') return new Response(stream(markup));
            if (url.pathname.endsWith('/user_timeline/42')) return Response.json({items: [], has_more: false});
            const id = url.pathname.split('/').pop();
            check(url.origin === 'https://m.douban.com' && url.pathname === '/rexxar/api/v2/status/' + id &&
                Object.hasOwn(replies, id), 'Unexpected detail request');
            lookup.push(id);
            return replies[id] instanceof Response ? replies[id] : Response.json(replies[id]);
        }, {event: (code, fields) => events.push({code, ...fields})}, version, {cookies: {ck: 'private-cookie'}}, db,
        {...user, statuses_count: total}, false);
        await task.run();
        return task;
    };
    try {
        const preview = old(71);
        preview.status.images = [image(small)];
        await db.status.bulkPut([preview, old(72)]);
        const rawPhoto = {large: {url: original.replace('/raw/', '/l/')}, raw: {url: original + '?ck=private-query'}};
        const legacy = post(71, card) + post(72);
        const missing = '<div class="status-item" data-sid="73"><div class="status-saying">Text</div>' + gallery + '</div>';
        const empty = '<div class="status-item" data-sid="74"></div>';
        const reshare = {...apiRow(74).status, text: '', reshared_status: {...apiRow(90).status, images: [image(original)]}};
        const repaired = await run(2, legacy + missing + empty, {
            72: {...apiRow(72).status, images: [image(original)]},
            73: {status: {...apiRow(73).status, images: [rawPhoto]}}, 74: reshare
        }, 4);
        const updated = await db.status.get(71);
        check(repaired.completion === 4 && lookup.sort().join() === '72,73,74' && !updated.status.images.length &&
            updated.status.card.image.normal.url === small && updated.status.create_time === '2026-10-11 10:00:00',
            'A stale cover or timestamp survived a verified web scan');
        const restored = await db.status.get(73);
        check(restored.status.images[0].large.url === original && restored.status.sharing_url.endsWith('/status/73/') &&
            restored.fromWeb && !restored.version &&
            (await db.status.get(74)).status.reshared_status.id === '90' && !await db.status.get(90),
            'Detail lost the image, changed upload eligibility or counted the original twice');
        check(events.some(e => e.code === 'statusWebSummary' && e.illustrated === 3 && e.reposts === 1) &&
            !/private-|https?:/.test(JSON.stringify(events)), 'Unsafe or incorrect detail diagnostics');
        await run(3, legacy, {}, 2);
        check((await db.status.get(72)).status.images[0].large.url === original, 'A repeat scan erased verified images');
        for (const reply of [new Response('', {status: 404}), apiRow(99),
            {status: {...apiRow(75).status, author: {id: 999, name: 'Other'}, images: [image(original)]}},
            {...apiRow(75).status, images: []}]) {
            let code;
            try {
                await run(4, post(75, gallery), {75: reply}, 1);
            } catch (error) {
                code = TaskError.diagnostic(error).code;
            }
            check(code === 'statusIncomplete' && !(await db.status.get(75)).status.images.length &&
                (await versions.get('status')).version === 3, 'Unverified gallery was marked complete');
        }
        const ids = [81, 82, 83, 84];
        await db.status.bulkPut(ids.map(old));
        const textOnly = ids.map(id => post(id)).join('');
        const unavailable = Object.fromEntries(ids.map(id => [id, new Response('', {status: 404})]));
        lookup.length = 0;
        await run(5, textOnly, unavailable, ids.length);
        check(lookup.length === 3 && !(await db.status.get(84)).webChecked, 'Skipped legacy row was marked checked');
        lookup.length = 0;
        const available = Object.fromEntries(ids.map(id => [id, apiRow(id)]));
        available[84].status.images = [image(original)];
        await run(6, textOnly, available, ids.length);
        check(lookup.length === 4 && (await db.status.get(84)).status.images[0].large.url === original,
            'Retry lost a gallery after a temporary outage');
        await run(7, textOnly, {}, ids.length);
        const refused = () => new Response('Forbidden', {status: 403});
        const withGap = post(85, gallery) + post(86);
        const partial = await run(8, withGap, {85: refused()}, 2);
        check(partial.skipped === 1 && partial.completion === 2 && (await versions.get('status')).version === 7 &&
            (await db.status.get(85)).status.text === 'private-web', 'A missing photo erased a readable post or advanced the version');
        let failure;
        try {
            await run(9, withGap, {85: refused()}, 3);
        } catch (error) {
            failure = TaskError.diagnostic(error);
        }
        check(failure?.code === 'statusIncomplete', 'A missing photo also excused a missing broadcast');
        await db.status.bulkPut([old(87), old(88)]);
        const optional = await run(10, post(87) + post(88), {87: refused()}, 2);
        check(!optional.skipped && optional.completion === 2 && (await versions.get('status')).version === 10 &&
            !(await db.status.get(87)).webChecked && !(await db.status.get(88)).webChecked,
            'Optional lookups without a confirmed gap blocked completion or disabled the next check');
    } finally {
        await db.delete();
    }
}

export async function checkStatus() {
    await checkDetailRepair();
    await checkBroadcastRecovery();
    await checkUnreadablePosts();
    await checkDesktopFailure(first, 'statusIncomplete');
    await checkDesktopFailure('<input type="password">', 'login');
    await checkDeferredDetails();
    await checkRetry();
}
