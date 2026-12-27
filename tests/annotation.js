import Annotation from '/tasks/annotation.js';
import Storage from '/storage.js';
import TaskError from '/services/TaskError.js';
import {isPublic} from '/tasks/migrate/outbound.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const api = (total, ...collections) => Response.json({total, collections});
const group = (id, ...notes) => ({subject: {id, title: 'Book'}, annotations: notes.map(id => ({id, is_public: true}))});
const details = (body = 'private-body') => '<h1>Note</h1><time datetime="2024-01-01"></time>' +
    '<div id="link-report"><p>' + body + '</p></div>';
const profile = '/people/sample/annotation/';
const book = profile + '91/';
const directory = '<div class="article"><div class="item"><a href="/subject/91/">Book</a>' +
    '<a href="' + book + '?ck=private-query">5 条笔记</a></div></div>' +
    '<aside><a href="/annotation/40/">Other</a></aside>';
const note = id => '<a href="/annotation/' + id + '/?ck=private-query">Note</a>';
const next = '<div class="paginator"><span class="next"><a href="?start=2&amp;ck=private-query">下一页</a></span></div>';
const full = id => ['/annotation/' + id + '/', details()];

export async function checkAnnotations() {
    const db = new Storage(93).local;
    const versions = db.table('version');
    let version = 0;
    async function run(steps, completed, code, profileCount) {
        const task = new Annotation();
        const previous = (await versions.get('annotation'))?.version;
        const events = [];
        task.init(async resource => {
            const url = new URL(resource);
            const [expected, response] = steps.shift() || [];
            let key;
            if (url.origin === 'https://m.douban.com') {
                check(url.pathname === '/rexxar/api/v2/user/93/annotations', 'Unexpected annotations API');
                key = 'api/' + url.searchParams.get('start');
            } else {
                check(url.origin === 'https://book.douban.com' && !url.href.includes('private-'), 'Unsafe annotation link');
                key = url.pathname + url.search;
            }
            check(key === expected, 'Unexpected note request ' + key + ' instead of ' + expected);
            return typeof response === 'string' ? new Response(response) : response;
        }, {event: (...event) => events.push(event)}, ++version, {cookies: {ck: 'demo'}}, db,
        {uid: 'sample', id: 93, annotations_count: profileCount}, false);
        let failure;
        try {
            await task.run();
        } catch (error) {
            failure = TaskError.diagnostic(error);
            if (!code || code !== failure.code) throw error;
        }
        check(!steps.length && code === failure?.code && task.completion === completed, 'Incorrect annotation completeness');
        check((await versions.get('annotation'))?.version === (code ? previous : version), 'Incomplete annotations published');
        check(!JSON.stringify({events, failure}).includes('private-'), 'Annotation details included in log');
        if (completed) check(events.some(([event, data]) => event === 'annotationPages' &&
            data.count === task.pages && data.total === completed), 'Missing note page statistics');
        return task;
    }

    try {
        const gap = 'annotationIncomplete';
        const first = await run([['api/0', api(2, group(91, 1, 2))], ['api/1', api(2, group(92, 8))],
            full(1), full(2), full(8)], 3);
        check(first.total === 3 && isPublic((await db.annotation.get(1)).annotation), 'Counted books as notes');
        const after = await run([['api/0', api(0)], [profile, directory], [book, note(1) + note(2) + next],
            [book + '?start=2', note(3) + note(4) + note(5)], ['/annotation/1/', details('new-body')],
            full(2), full(3), full(4), full(5)], 5);
        const row = await db.annotation.get(1);
        check(after.total === 5 && await db.annotation.where({subject: 91}).count() === 5 && await db.annotation.get(8),
            'Empty API lost web annotations or deleted previously collected notes');
        check(!isPublic(row.annotation) && row.history[1].fulltext.includes('private-body') &&
            row.annotation.create_time === '2024-01-01' && !row.annotation.url.includes('private-'), 'Unsafe web visibility or lost history');

        await run([['api/0', api(0)], [profile, note(6)], ['/annotation/6/', details() +
            '<div class="aside"><a href="/subject/97/">Book</a></div>']], 1);
        check((await db.annotation.get(6)).subject === 97, 'Failed to resolve subject in detail');
        await run([['api/0', api(1, {...group(91, 1), annotations_count: 2})], [profile, directory],
            [book, note(1) + note(2)], ['/annotation/1/', new Response('', {status: 404})], full(2)], 1, gap);
        check((await db.annotation.get(1)).annotation.fulltext.includes('new-body'), 'Failed detail erased older body');
        await run([['api/0', api(0)], [profile, directory], [book, note(1) + note(2) + next],
            [book + '?start=2', note(1) + note(2)], full(1), full(2)], 2, gap);
        await run([['api/0', api(0)], [profile, '<div>Unexpected layout</div>']], 0, gap);
        await run([['api/0', api(0)], [profile, '还没有写过读书笔记']], 0, gap, 1);
        await run([['api/0', api(0)], [profile, '<input type="password">']], 0, 'login');
        await run([['api/0', api(1, group(91, 9))], ['/annotation/9/', details() +
            '<a rel="author" href="https://www.douban.com/people/another/">Other</a>']], 0, gap);
        await run([['api/0', api(0)], [profile, directory.replace('</div></div>',
            '</div><a href="' + profile + '92/">More</a></div>')], [book, new Response('', {status: 404})],
            [profile + '92/', note(8)], full(8)], 1, gap);
        check((await db.annotation.get(8)).version === version, 'One missing book prevented a later book from being saved');
        check(!await db.annotation.get(9), 'Mixed another account into annotations');
        const groupPage = '<ul><li>' + note(1) + '<span class="pl">页码：第 12 页</span></li>' +
            '<li data-page="23" data-chapter="The middle">' + note(2) + '</li>' +
            '<li>' + note(3).replace('Note', '第34页') + '</li><li>' + note(4) + '</li><li>' + note(5) + '</li></ul>';
        const metadata = await run([['api/0', api(0)], [profile, directory], [book, groupPage], full(1), full(2), full(3),
            ['/annotation/4/', '<ul><li>页码：第45页 2012-08-17 13:35:39</li><li>章节：The last</li></ul>' + details()],
            ['/annotation/5/', '<h1>5. Name 99</h1><nav data-page="33"></nav><div class="paginator"><span class="page">66</span></div>' +
                details('页码：第44页<span class="page">91</span>')]], 5);
        const positions = await db.annotation.where({subject: 91}).toArray();
        check(metadata.pages === 4 && positions.map(row => row.annotation.page).join() === '12,23,34,45,' &&
            positions[1].annotation.chapter === 'The middle' && positions[3].annotation.chapter === 'The last' &&
            positions.every(row => !isPublic(row.annotation)), 'Incorrect page, chapter or web privacy');
        const sparse = await run([['api/0', api(1, group(91, 2, 5))], full(2),
            ['/annotation/5/', '<input type="hidden" name="page" value="56">' + details()]], 2);
        check(sparse.pages === 2 && (await db.annotation.get(2)).annotation.page === 23 &&
            (await db.annotation.get(2)).annotation.chapter === 'The middle' && (await db.annotation.get(5)).annotation.page === 56,
            'Metadata lost during sparse refresh');
        await run([['api/0', api(1, group(91, 9))], ['/annotation/9/', details() +
            '<div class="aside"><div class="subject"><a href="/subject/92/">Other book</a></div></div>']], 0, gap);
        check(!await db.annotation.get(9), 'Unrelated book accepted in annotation details');
        await run([['api/0', Response.json({message: '需要登录'})]], 0, 'login');
        await run([['api/0', '<input type="password">']], 0, 'login');
        await run([['api/0', api(0)], [profile, '还没有写过读书笔记']], 0);
        check(await db.annotation.count() === 7, 'Fresh empty result purged historical notes');
    } finally {
        await db.delete();
    }
}
