// Run in the isolated service-page fixture with Chrome's DOM and IndexedDB.
import Blacklist from '/tasks/blacklist.js';
import TaskError from '/services/TaskError.js';
import Storage from '/storage.js';
import Service from '/service.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const list = rows => '<div class="obss namel">' + rows + '</div>';
const first = list(
    '<dl><dt><a class="nbg" href="https://www.douban.com/people/one/">' +
    '<img class="imgg" src="//img1.doubanio.com/icon/u501-2.jpg" alt="One"></a></dt></dl>' +
    '<dl><a href="/people/two?ck=private-value#fragment">Two</a></dl>');
const next = '<div class="paginator"><span class="next"><a href="?start=2&ck=private-value">下一页</a></span></div>';
const second = list(
    '<dl><a href="//www.douban.com/people/three"><img alt="Three" src="/default.png"></a></dl>' +
    '<dl data-user-id="504"><a href="/people/four/">Four</a></dl>');
const unknown = '<div id="content">private-value</div>';

async function checkSnapshots() {
    const db = new Storage(99).local;
    await db.open();
    const versions = db.table('version');
    const readVersion = async () => (await versions.get('blacklist')).version;
    const rows = version => db.blacklist.where({version}).toArray();
    async function run(version, pages, isOtherUser = false) {
        const task = new Blacklist();
        const starts = [];
        task.init(async url => {
            const offset = new URL(url).searchParams.get('start');
            check(url === 'https://www.douban.com/contacts/blacklist?start=' + offset, 'Unexpected profile or query request');
            const body = pages[offset];
            check(body !== undefined && !starts.includes(offset), 'Unexpected or repeated page request');
            starts.push(offset);
            return typeof body === 'string' ? new Response(body) : body;
        }, null, version, {cookies: {ck: 'private-value'}}, db, {}, isOtherUser);
        await task.run();
        check(task.total === Object.keys(pages).length && task.completion === task.total, 'Invalid page progress');
    }
    async function expectFailure(pages, stage, page, code) {
        let failure;
        try {
            await run(2, pages);
        } catch (error) {
            failure = TaskError.diagnostic(error);
        }
        check(failure?.stage === stage && failure.page === page && failure.code === code,
            'Unexpected failure for ' + stage + '/' + page + '/' + code + ' ' + JSON.stringify(failure));
        check(await readVersion() === 1 && (await rows(1)).length === 4 && !(await rows(2)).length,
            'A failed backup replaced the previous blocklist or left partial rows');
    }
    try {
        await run(1, {0: first + next, 2: second});
        const users = (await rows(await readVersion())).map(row => row.user);
        check(users.map(user => user.uid).join() === 'one,two,three,four', 'A blocklist row was lost');
        check(users[0].id === '501' && users[0].name === 'One' && users[3].id === '504', 'Missing numeric user IDs');
        check(users[1].name === 'Two' && users[1].avatar === null && users[1].url === 'https://www.douban.com/people/two/',
            'Missing portrait or relative link mishandled');
        check(users[2].uri.endsWith('/three') && users[2].name === 'Three' && !JSON.stringify(users).includes('private-value'),
            'Profile fallback required an extra lookup or retained private parameters');

        await expectFailure({0: unknown}, 'parse', 1, 'parse');
        await expectFailure({0: '<form><input type="password"></form>'}, 'parse', 1, 'login');
        await expectFailure({0: list('<dl><a href="https://invalid.example/people/wrong/">Bad</a></dl>')}, 'parse', 1, 'parse');
        await expectFailure({0: first + next, 2: second + '<form><input type="password"></form>'}, 'parse', 2, 'login');
        await expectFailure({0: first + next, 2: first}, 'parse', 2, 'parse');
        await expectFailure({0: first + next, 2: list('<dl>Missing identity</dl>')}, 'parse', 2, 'parse');
        await expectFailure({0: first + next, 2: new Response(unknown, {status: 503})}, 'fetch', 2, 'http');
        await expectFailure({0: first + next.replace('start=2', 'start=0')}, 'parse', 1, 'parse');
        await expectFailure({0: first + next.replace('?start', 'https://invalid.example/contacts/blacklist?start')}, 'parse', 1, 'parse');
        await expectFailure({0: {status: 200, redirected: true, url: 'https://www.douban.com/contacts/list'}}, 'fetch', 1, 'response');
        await expectFailure({0: first + next, 2: '<div id="content">黑名单为空</div>'}, 'parse', 2, 'parse');

        // Abort the real IndexedDB transaction after the user rows were added.
        function failWrite() { throw new DOMException('private-value', 'QuotaExceededError'); }
        versions.hook('updating', failWrite);
        try {
            await expectFailure({0: second}, 'save', 1, 'quota');
        } finally {
            versions.hook('updating').unsubscribe(failWrite);
        }
        const countOnly = '<div class="paginator"><span class="thispage" data-total-page="2">1</span></div>';
        await run(3, {0: first + countOnly, 72: second});
        check(await readVersion() === 3 && (await rows(3)).length === 4, 'Legacy pagination failed');
        await run(4, {0: '<div id="content"><div class="article"><p>你的黑名单里还没有人</p></div></div>'});
        check(await readVersion() === 4 && !(await rows(4)).length, 'Could not confirm explicit empty list');
        let rejected;
        try {
            await run(5, {}, true);
        } catch (error) {
            rejected = error instanceof TaskError;
        }
        check(rejected && await readVersion() === 4, 'Expected a clean refusal for another account');
    } finally {
        db.close();
    }
}

async function checkService() {
    const service = await Service.getInstance();
    const previous = window.fetch;
    const interval = service.requestInterval;
    let response = unknown;
    let interestRequests = 0;
    window.fetch = async (resource, init) => {
        if (new URL(resource, location.href).pathname.endsWith('/interests')) interestRequests++;
        if (String(resource) === 'https://www.douban.com/contacts/blacklist?start=0') {
            check(init.credentials === 'include', 'Missing authenticated blocklist request');
            return new Response(response);
        }
        return previous(resource, init);
    };
    try {
        service.requestInterval = 0;
        await service.createJob(null, null, [{name: 'Interest'}, {name: 'Blacklist'}]);
        await service.open();
        const job = await service.read();
        const completedRequests = interestRequests;
        const logs = document.querySelector('.logs');
        check(completedRequests > 0 && job.completed.includes('interest') && document.querySelector('.job').textContent.includes('黑名单 0 / 1 页'),
            'Missing completed interest backup or initial page progress');
        check(!service.debug && job.state === 'failed' && document.querySelector('.service-status').textContent === '未完成',
            'An unknown page was accepted as a complete backup');
        check(logs.textContent.includes('黑名单') && logs.textContent.includes('第 1 页') && logs.textContent.includes('解析')
            && !logs.parentElement.classList.contains('is-hidden'), 'Missing diagnostics with debug off');
        check(!/private-value|fake-verification|https?:/.test(logs.textContent + JSON.stringify(job)),
            'Sensitive data in the service state or log');
        response = first;
        const retry = document.querySelector('.service-ctrl[name="start"]');
        check(!retry.classList.contains('is-hidden'), 'Retry is hidden');
        retry.click();
        for (let n = 0; n < 100 && (await service.read()).state !== 'completed'; n++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        const retried = await service.read();
        check(interestRequests === completedRequests, 'Retry replayed a completed backup');
        check(retried.state === 'completed' && retried.id === job.id && retried.completed.includes('blacklist'),
            'Retry could not complete the original job');
    } finally {
        window.fetch = previous;
        service.requestInterval = interval;
    }
}

export async function checkBlocklist() {
    await checkSnapshots();
    await checkService();
}
