// Exercises the real DOM parser and IndexedDB with entirely synthetic mail.
import Doumail from '/tasks/doumail.js';
import TaskError from '/services/TaskError.js';
import Storage from '/storage.js';
import Service from '/service.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const contact = id => '<li><div class="operations"><a class="post_link report" data-id="' + id +
    '" data-sname="private-name" data-slink="/people/private-name/"></a></div>' +
    '<div class="title"><a class="url" href="/doumail/private-link/"></a>' +
    '<span class="time">昨天</span><p>private-preview</p></div></li>';
const listing = rows => '<div class="doumail-list"><ul>' + rows + '</ul></div>';
const inbox = (start, size) => listing(Array.from({length: size}, (_, index) => contact(start + index)).join(''));
const next = offset => '<div class="paginator"><span class="next"><a href="?start=' + offset +
    '&amp;ck=private-query">下一页</a></span></div>';
const chat = id => '<div class="chat" data="' + id + '"><div class="info"><span class="time">12:34</span></div>' +
    '<div class="content">private-message</div></div>';
const page = (id, more = '0') => ({more, html: chat(id)});

async function checkPages() {
    const db = new Storage(98).local;
    await db.open();

    // Bound each endpoint to the fixture size. A runaway loop must fail immediately.
    async function run(pages, batches, failure, completed = 0) {
        const task = new Doumail();
        const offsets = [];
        const conversations = new Set(batches.map(batch => batch[0])).size;
        let calls = 0;
        const request = async (resource, init) => {
            const url = new URL(resource);
            check(url.origin === 'https://www.douban.com', 'Unexpected mail host');
            if (url.pathname === '/doumail/') {
                const offset = url.searchParams.get('start');
                check(Object.hasOwn(pages, offset) && !offsets.includes(offset) && url.search === '?start=' + offset,
                    'Repeated or unexpected inbox request');
                offsets.push(offset);
                return new Response(pages[offset]);
            }
            check(url.pathname === '/j/doumail/loadmore' && init.method === 'POST' && ++calls <= batches.length,
                'Repeated or unexpected message request');
            const [id, start, body] = batches[calls - 1];
            check(Number(init.body.get('target_id')) === id && Number(init.body.get('start')) === start,
                'Unexpected contact or message offset');
            if (!failure) check(task.total === conversations, 'Wrong live denominator');
            return Response.json(body);
        };
        task.init(request, null, 1, {cookies: {ck: 'private-cookie'}}, db, {}, false);
        let error;
        try {
            await task.run();
        } catch (cause) {
            error = cause;
        }
        if (!failure && error) throw error;
        if (failure) {
            check(error && TaskError.diagnostic(error).code === failure && task.completion === completed,
                'Expected incomplete mail with ' + failure);
        }
        check(offsets.length === Object.keys(pages).length && calls === batches.length, 'Incomplete mail fixture');
        return task;
    }

    try {
        const bogus = '<div class="paginator"><span class="thispage" data-total-page="922337203685477500">1</span></div>';
        const batches = Array.from({length: 46}, (_, i) => [i + 1, 0, page(i + 1)]);
        batches.splice(0, 1, [1, 0, page(1, true)], [1, 1, {more: false, html: chat(1) + chat(47)}]);
        const task = await run({0: inbox(1, 20) + bogus, 20: inbox(21, 20), 40: inbox(41, 6) + bogus}, batches);
        check(task.total === 46 && task.completion === 46 && task.messages === 47,
            'Inflated conversation total or duplicate message count');
        check(await db.doumailContact.orderBy('rank').count() === 46 && await db.doumail.count() === 47,
            'Saved data does not match the reported totals');

        const overlap = await run({0: inbox(1, 2) + next(2), 2: inbox(2, 2)}, [[1, 0, page(1)], [2, 0, page(2)], [3, 0, page(3)]]);
        check(overlap.total === 3 && overlap.completion === 3, 'Overlapping inbox pages counted twice');
        const empty = await run({0: inbox(1, 0) + bogus}, []);
        check(empty.total === 0 && empty.completion === 0 && empty.messages === 0, 'Empty inbox reported phantom items');
        await run({0: inbox(1, 1)}, [[1, 0, {err: '0', more: 'false', html: chat(1)}]]);
        await run({0: inbox(1, 1) + next(2), 2: '<div class="doumail-list"></div>'}, [[1, 0, page(1)]]);
        await run({0: '<div>unexpected</div>'}, [], 'mailFormat');
        await run({0: inbox(0, 1)}, [], 'mailContact');
        await run({0: inbox(1, 1) + next(1), 1: inbox(1, 1)}, [], 'mailRepeated');
        await run({0: inbox(1, 1) + next(0)}, [], 'mailPagination');
        await run({0: inbox(1, 1) + next(922337203685477500)}, [], 'mailPagination');
        await run({0: inbox(1, 1) + next(1).replace('?start', 'https://invalid.example/doumail/?start')}, [], 'mailPagination');
        await run({0: inbox(1, 1)}, [[1, 0, page(1, 'unexpected')]], 'mailFormat');
        await run({0: inbox(1, 1)}, [[1, 0, {more: true, html: ''}]], 'mailEmpty');
        await run({0: inbox(1, 1)}, [[1, 0, page(1, true)], [1, 1, page(1, true)]], 'mailRepeated');
        await run({0: inbox(1, 1)}, [[1, 0, page('bad')]], 'mailMessage');
        await run({0: inbox(1, 2)}, [[1, 0, {err: '请求频繁'}]], 'mailRate');
        await run({0: inbox(1, 2)}, [[1, 0, {err: '请先登录'}]], 'login');
        await run({0: inbox(1, 2)}, [[1, 0, {err: '没有权限'}], [2, 0, page(2)]], 'mailIncomplete', 1);
        await run({0: inbox(1, 4)}, [1, 2, 3].map(id => [id, 0, {err: 'private-failure'}]), 'mailIncomplete');
        function failSave() { throw new DOMException('private-storage', 'QuotaExceededError'); }
        db.doumail.hook('creating', failSave);
        try {
            await run({0: inbox(100, 1)}, [[100, 0, page(100)]], 'quota');
            check(!await db.doumailContact.get(100), 'A failed transaction left a partial contact');
        } finally {
            db.doumail.hook('creating').unsubscribe(failSave);
        }
        check(await db.doumail.count() === 47, 'Retry duplicated or removed earlier messages');

        const typed = listing(
            contact('').replace('<li>', '<li data-user-id="51">') +
            contact('0').replace('data-id', 'data-target-id="52" data-id') +
            contact('bad').replace('private-name/', '53/') +
            '<li data-id="456"><div class="pic"><a href="/people/54/"></a></div></li>' +
            contact('').replace('private-link/', 'chat/55/') +
            contact('').replace('private-link/', '?target_id=56&amp;ck=private-secret') +
            contact('').replace('private-link/', '57/') +
            contact('').replace('private-link/', 'write?to=58') +
            '<li><div class="operations"><input type="hidden" name="target_id" value="59"></div></li>' +
            contact('55'));
        const recovered = await run({0: typed}, Array.from({length: 9}, (_, i) => [51 + i, 0, page(51 + i)]));
        check(recovered.completion === 9 && recovered.total === 9, 'Recovery duplicated or dropped contacts');
        check((await db.doumailContact.get(54)).contact.url.endsWith('/people/54/') &&
            !await db.doumailContact.get(456), 'A generic row ID took precedence over a profile');
        check((await db.doumailContact.get(56)).url === 'https://www.douban.com/doumail/?target_id=56',
            'Unexpected query parameters were saved with the thread');

        // The second page contains both an unsupported row and a readable one.
        // A third page and all usable threads must still be backed up.
        const broken = contact('0').replace('/doumail/private-link/', 'https://www.douban.com.invalid/doumail/61/');
        const mixed = {0: inbox(60, 1) + next(1), 1: listing(broken + contact(62)) + next(3), 3: inbox(63, 1)};
        const valid = [60, 62, 63].map(id => [id, 0, page(id)]);
        const partial = await run(mixed, valid, 'mailIncomplete', 3);
        check(partial.total === 4 && partial.messages === 3 && partial.discovered === 4 &&
            partial.page === 2 && partial.conversation === 2 && !partial.batch, 'Misreported unresolved row');
        check(!await db.doumailContact.get(61) && await db.doumail.get(63), 'Guessed a contact or lost a later history');
        const before = await db.doumail.count();
        const repaired = {...mixed, 1: listing(contact(61) + contact(62)) + next(3)};
        const retried = await run(repaired, [60, 61, 62, 63].map(id => [id, 0, page(id)]));
        check(retried.completion === 4 && await db.doumail.count() === before + 1,
            'Retry did not recover only the missing conversation');

        const none = listing(broken);
        await run({0: inbox(60, 1) + next(1), 1: none + next(2), 2: inbox(62, 1)}, valid.slice(0, 2), 'mailIncomplete', 2);
        const repeated = await run({0: none + next(1), 1: none + next(2)}, [], 'mailContact');
        check(repeated.total === 1, 'Repeated unresolved page inflated the total');
        await run({0: none + next(1), 1: listing(contact('bad')) + next(2), 2: listing(contact('')) + next(3)}, [], 'mailContact');
        await run({0: listing(
            '<li data-id="61"></li>' +
            contact('61').replace('private-name/', '62/') +
            contact('61').replace('private-link/', 'chat/62/') +
            contact('61').replace('private-link/', '61/?target_id=62') +
            contact('61').replace('<li>', '<li><div class="pic"><a href="/people/62/"></a></div>') +
            contact('').replace('private-link/', '?id=61') +
            contact('').replace('private-link/', 'chat/9007199254740993/') +
            contact('').replace('private-preview', '<a class="url" href="/doumail/61/">private-preview</a>') +
            contact('61').replace('<li>', '<li data-target-id="62">') +
            contact('').replace('/doumail/private-link/', 'https://private-user@www.douban.com/people/61/')
        )}, [], 'mailContact');
    } finally {
        db.close();
    }
}

async function checkRetry() {
    const service = await Service.getInstance();
    const previous = window.fetch;
    const interval = service.requestInterval;
    const debug = service.debug;
    const db = new Storage(42).local;
    let retry = false;
    let requests = 0;
    window.fetch = async (resource, init) => {
        const url = new URL(resource, location.href);
        if (url.hostname !== 'www.douban.com') return previous(resource, init);
        check(++requests <= 6 && init.credentials === 'include', 'Unexpected mail service request');
        if (url.pathname === '/doumail/') return new Response(inbox(70000123, 1));
        check(url.pathname === '/j/doumail/loadmore', 'Unexpected history endpoint');
        if (init.body.get('start') === '0') return Response.json(page(90000456, true));
        return Response.json(retry ? page(90000457) : {err: 'private-error', more: false, html: ''});
    };
    try {
        service.requestInterval = 0;
        service.debug = false;
        await service.createJob(null, null, [{name: 'Doumail'}]);
        await service.open();
        const failed = await service.read();
        const progress = failed.progress[0];
        check(failed.state === 'failed' && progress.total === 1 && progress.completion === 0 && progress.messages === 1,
            'A partially saved conversation was marked complete');
        check(await db.doumailContact.count() === 1 && await db.doumail.count() === 1, 'Earlier message batch was lost');
        const logs = document.querySelector('.logs').textContent;
        check(failed.diagnostics.some(entry => entry.code === 'mailWarning' && entry.conversation === 1 && entry.batch === 2)
            && logs.includes('豆邮') && logs.includes('第 1 个会话') && logs.includes('消息'), 'Missing mail error context');
        check(logs.includes('消息第 2 批') && logs.includes('会话统计完成') && !logs.includes('POST'),
            'Default log lost progress or included debug requests');
        const secret = /private-|fake-verification|70000123|9000045[67]|https?:/;
        check(!secret.test(JSON.stringify(failed) + document.querySelector('[name="service"]').textContent),
            'Private mail details in the service state or UI');

        const filter = document.querySelector('#problems-only');
        filter.click();
        const filtered = document.querySelector('.logs').textContent;
        check(!filtered.includes('会话统计完成') && filtered.includes('消息第 2 批'), 'Log filtering hid the wrong events');
        let copied;
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async text => { copied = text; }}});
        try {
            document.querySelector('#copy-log').click();
            check(copied === filtered && !secret.test(copied), 'Copied logs contain unexpected details');
        } finally {
            delete navigator.clipboard;
        }
        filter.click();
        service.debug = true;
        retry = true;
        document.querySelector('.service-ctrl[name="start"]').click();
        for (let n = 0; n < 150 && (await service.read()).state !== 'completed'; n++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        const done = await service.read();
        check(done.id === failed.id && done.state === 'completed' && done.progress[0].completion === 1
            && done.progress[0].messages === 2 && await db.doumail.count() === 2, 'Mail retry lost or duplicated messages');
        const details = document.querySelector('.logs').textContent;
        check(details.includes('POST 消息记录') && details.includes('HTTP 200') && details.includes('已保存')
            && details.includes('次请求') && details.includes('继续未完成') && document.querySelector('.job').textContent.includes('已保存 2 条消息'),
            'Missing HTTP, retry or saved-message details');
        check(!secret.test(JSON.stringify(done) + document.querySelector('[name="service"]').textContent),
            'Private details leaked on mail retry');

        // A missing identifier on page two is a visible gap, even after every
        // accessible conversation has been saved. Do not expose the row.
        let repaired = false;
        window.fetch = async (resource, init) => {
            const url = new URL(resource, location.href);
            if (url.hostname !== 'www.douban.com') return previous(resource, init);
            if (url.pathname === '/doumail/') {
                if (url.search === '?start=0') return new Response(inbox(70000123, 1) + next(1));
                check(url.search === '?start=1', 'Unexpected inbox offset');
                return new Response(repaired ? inbox(1, 0) : listing(contact('private-invalid')));
            }
            check(init.body.get('target_id') === '70000123', 'Sent an invalid participant to the server');
            return Response.json({more: false, html: chat(90000456) + chat(90000457)});
        };
        await service.createJob(null, null, [{name: 'Doumail'}]);
        await service.open();
        const skipped = await service.read();
        check(skipped.state === 'failed' && skipped.progress[0].completion === 1 && skipped.progress[0].total === 2 &&
            skipped.diagnostics.some(event => event.code === 'mailContact' && event.page === 2 && event.count === 1) &&
            skipped.diagnostics.at(-1).code === 'mailIncomplete' && !skipped.diagnostics.at(-1).batch,
            'Unrecognized contact was hidden or reported with an unrelated message batch');
        check(!secret.test(JSON.stringify(skipped) + document.querySelector('[name="service"]').textContent),
            'Unrecognized conversation exposed private details');
        repaired = true;
        await service.resume(skipped.id);
        check((await service.read()).state === 'completed' && await db.doumail.count() === 2,
            'Retry failed after a skipped row disappeared');
    } finally {
        db.close();
        service.requestInterval = interval;
        service.debug = debug;
        window.fetch = previous;
    }
}

export async function checkDoumail() {
    await checkPages();
    await checkRetry();
}
