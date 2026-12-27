import Doulist from '/tasks/doulist.js';
import Storage from '/storage.js';
import TaskError from '/services/TaskError.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const list = (id, count) => ({id, title: 'List ' + id, items_count: count,
    url: 'https://www.douban.com/doulist/' + id + '/?ck=private-link', is_private: false});
const batch = (total, ...doulists) => Response.json({total, doulists});
const item = id => '<div class="doulist-item" id="item' + id + '"><div class="bd doulist-book">' +
    '<div class="title"><a href="https://book.douban.com/subject/101/">Book ' + id + '</a></div></div></div>';
const legacy = (id, title) => '<div class="doulist-item" id="item' + id + '">' +
    '<div class="source">来自：豆瓣广播</div><div class="bd doulist-status">' +
    '<a class="lnk-doulist-add" data-id="90" data-cate="3055" data-title="' + title + '" data-canview="True" ' +
    'data-url="https://www.douban.com/people/demo/status/90/?ck=private-link"></a>' +
    '<div class="status-text">private-post</div><div class="status-images">' +
    '<a style="background-image: url(https://img.doubanio.com/example.jpg?ck=private-link)"></a>' +
    '<img src="https://invalid.example/test"></div></div><div class="comment-item"><blockquote>' +
    '<span class="comment">private-comment</span></blockquote></div></div>';
const pager = '<div class="paginator"><span class="next"><a href="?start=1&amp;ck=private-link">下一页</a></span></div>';
const both = count => ({owned_doulist_count: count, following_doulist_count: count});
const directory = '/people/demo/doulists';
const owned = directory + '/all?start=0';
const following = directory + '/collect?start=0';
const emptyAPI = () => [['owned/0', batch(0)], ['following/0', batch(0)]];
const redirect = (path, body) => Object.defineProperties(new Response(body), {
    redirected: {value: true}, url: {value: new URL(path, 'https://www.douban.com').href}
});

export async function checkDoulist() {
    const db = new Storage(94).local;
    const versions = db.table('version');
    let version = 0;
    async function run(profile, steps, code, completed) {
        const task = new Doulist();
        const events = [];
        task.events = events;
        const previous = (await versions.get('doulist'))?.version;
        task.init(async resource => {
            const url = new URL(resource);
            const [expected, response] = steps.shift() || [];
            let key;
            if (url.origin === 'https://m.douban.com') {
                check(task.total === 0, 'List total guessed before enumeration');
                const route = url.pathname.match(/^\/rexxar\/api\/v2\/user\/94\/(owned|following)_doulists$/);
                check(route && url.searchParams.get('ck') === 'test', 'Unexpected list API');
                key = route[1] + '/' + url.searchParams.get('start');
            } else {
                check(url.origin === 'https://www.douban.com' && !url.href.includes('private-'), 'Unsafe list fetch');
                key = url.pathname + url.search;
            }
            check(key === expected, 'Unexpected list request ' + key + ' instead of ' + expected);
            return typeof response === 'string' ? new Response(response) : response;
        }, {event: (key, data) => events.push({key, data})}, ++version,
        {cookies: {ck: 'test'}}, db, {id: 94, uid: 'demo', ...profile}, false);
        let failure;
        try {
            await task.run();
        } catch (error) {
            failure = TaskError.diagnostic(error);
            if (!code || code !== failure.code) throw error;
        }
        check(!steps.length && failure?.code === code && task.completion === completed, 'Wrong doulist completion');
        check((await versions.get('doulist'))?.version === (code ? previous : version), 'Incomplete list published');
        check(!/private-|https?:|\/people\//.test(JSON.stringify({failure, events})), 'Private data in diagnostics');
        return task;
    }

    try {
        const initial = await run(both(0), [
            ['owned/0', batch(2, list(1, 2))], ['owned/1', batch(2, list(2, 1))], ['following/0', batch(1, list(3, 2))],
            ['/doulist/1/?start=0', legacy(10, 'Original') + pager], ['/doulist/1/?start=1', item(11)],
            ['/doulist/2/?start=0', item(12)], ['/doulist/3/?start=0', item(13)], ['/doulist/3/?start=1', item(14)]
        ], undefined, 3);
        const saved = await db.doulistItem.get(10);
        check(initial.total === 3 && (await db.doulist.get(3)).type === 'following' && await db.doulistItem.count() === 5,
            'List counts or ownership lost');
        check(saved.item.extra.status.images.join() === 'https://img.doubanio.com/example.jpg' &&
            saved.item.comment === 'private-comment' && saved.item.source === '豆瓣广播' &&
            !saved.item.url.includes('private-') && (await db.doulistItem.get(11)).item.title === 'Book 11',
            'Missing button, comment or embedded image broke list backup');

        const short = 'doulistIncomplete';
        const single = () => [['owned/0', batch(1, list(1, 2))], ['following/0', batch(0)]];
        await run(both(0), [...single(), ['/doulist/1/?start=0', legacy(10, 'Wrong') + pager],
            ['/doulist/1/?start=1', item(10)]], short, 0);
        await run(both(0), [...single(), ['/doulist/1/?start=0', legacy(10, 'Wrong')],
            ['/doulist/1/?start=1', new Response('', {status: 404})]], short, 0);
        await run(both(0), [...single(), ['/doulist/1/?start=0', item(10) + pager.replace('start=1', 'start=2')]], short, 0);
        await run(both(0), [...single(), ['/doulist/1/?start=0', item(10) + pager.replace('?', 'https://invalid.example/?')]], short, 0);
        await run(both(0), [...single(), ['/doulist/1/?start=0', '<div class="doulist-item">Bad row</div>']], short, 0);
        await run(both(0), [...single(), ['/doulist/1/?start=0', '<input type="password">']], 'login', 0);
        await run(both(0), [['owned/0', new Response('', {status: 429})]], 'login', 0);
        check((await db.doulistItem.get(10)).item.title === 'Original' && (await db.doulist.get(1)).version === 1,
            'A failed page replaced a previously verified list');

        await run(both(0), [['owned/0', batch(1, {...list(1, 2), is_private: true})], ['following/0', batch(0)],
            ['/doulist/1/?start=0', legacy(10, 'Changed') + item(11)]], undefined, 1);
        const updated = await db.doulistItem.get(10);
        check(updated.history[1].title === 'Original' && updated.item.title === 'Changed' &&
            (await db.doulist.get(1)).doulist.is_private && await db.doulistItem.count() === 5,
            'Edited data, new privacy level or historical entries lost');
        await run(both(0), [...single(), ['/doulist/1/?start=0',
            '<div class="doulist-item" id="item10">此条目已被删除</div>' + item(11)]], undefined, 1);
        const hidden = (await db.doulistItem.get(10)).item;
        check(hidden.title === 'Changed' && hidden.can_view === false, 'Hidden entry lost the previous backup');

        const profile = '<div id="content"><div class="article"><h2>创建的豆列</h2>' +
            '<a href="/doulist/4/">Owned</a><h2>收藏的豆列</h2>' +
            '<a href="/people/demo/doulists/collect?ck=private-query">全部</a></div>' +
            '<aside><a href="/doulist/6/">Recommendation</a></aside></div>';
        await run(both(1), [['owned/0', batch(0)], ['following/0', batch(0)], ['/people/demo/doulists', profile],
            ['/people/demo/doulists/collect?start=0', '<a href="/doulist/5/">Saved</a>'],
            ['/doulist/4/?start=0', item(15)], ['/doulist/5/?start=0', item(16)]], undefined, 2);
        check((await db.doulist.get(4)).type === 'owned' && (await db.doulist.get(5)).type === 'following' &&
            !await db.doulist.get(6), 'Profile list recovery classified an unrelated list');
        await run({}, [...emptyAPI(), [directory, '<div>Unknown markup</div>'],
            [owned, '<div>Unknown markup</div>'], [following, '<div>暂无豆列</div>']], short, 0);
        await run({}, [...emptyAPI(), [directory, '<div>暂无豆列</div>'],
            [owned, '<div>暂无豆列</div>'], [following, '<div>暂无豆列</div>']], undefined, 0);

        await run(both(0), [['owned/0', batch(2, list(1, 1))], ['owned/1', batch(2)], ['following/0', batch(0)],
            ['/people/demo/doulists', profile], ['/doulist/1/?start=0', item(11)],
            ['/doulist/4/?start=0', item(15)]], undefined, 2);
        await run(both(1), [['owned/0', batch(2, list(1, 1))], ['owned/1', batch(2, list(1, 1))],
            ['following/0', batch(1, list(2, 1))], ['/people/demo/doulists', '<h2>创建的豆列</h2>'],
            [owned, '<div>Unknown markup</div>'], ['/doulist/1/?start=0', item(11)],
            ['/doulist/2/?start=0', item(12)]], short, 2);

        // Empty mobile responses and no profile counts. The desktop directory
        // redirects to the first category, sometimes under the numeric alias.
        const link = id => '<a href="/doulist/' + id + '/?ck=private-list">List ' + id + '</a>';
        const redirected = await run({}, [...emptyAPI(),
            [directory, redirect('/people/94/doulists/all/?ck=private-query', '<div class="article">' +
                link(20) + link(20) + '<aside>' + link(90) + '</aside>' +
                pager.replace('?start', '/people/demo/doulists/all?start') + '</div>')],
            ['/people/demo/doulists/all?start=1', link(21)],
            [following, redirect('/people/94/doulists/collect/', link(22))],
            ['/doulist/20/?start=0', item(200)], ['/doulist/21/?start=0', item(210)], ['/doulist/22/?start=0', item(220)]
        ], undefined, 3);
        check((await db.doulist.get(20)).type === 'owned' && (await db.doulist.get(21)).type === 'owned' &&
            (await db.doulist.get(22)).type === 'following' && !await db.doulist.get(90) &&
            redirected.events.some(e => e.key === 'doulistFollowing' && e.data.count === 1) &&
            redirected.events.some(e => e.key === 'doulistOwned' && e.data.count === 2), 'Canonical list routing failed');
        await run({}, [...emptyAPI(), [directory, redirect('/people/demo/doulists/collect', link(22))],
            [owned, link(20)], ['/doulist/20/?start=0', item(200)], ['/doulist/22/?start=0', item(220)]], undefined, 2);
        await run({}, [...emptyAPI(), [directory, new Response('', {status: 404})],
            [owned, link(20)], [following, link(22)], ['/doulist/20/?start=0', item(200)],
            ['/doulist/22/?start=0', item(220)]], undefined, 2);
        const gap = await run({}, [...emptyAPI(), [directory, redirect('/people/another/doulists/all', link(90))]], short, 0);
        check(gap.total === 0 && gap.events.some(e => e.key === 'doulistRedirect') && !await db.doulist.get(90),
            'A different account was accepted or the number of lists was fabricated');
        await run({}, [...emptyAPI(), [directory, redirect('https://invalid.example/people/demo/doulists', link(90))]], short, 0);
        await run({}, [...emptyAPI(), [directory, redirect('/people/demo/doulists/all', link(20))],
            [following, redirect('/people/demo/doulists/all', link(90))], ['/doulist/20/?start=0', item(200)]], short, 1);
        await run({}, [...emptyAPI(), [directory, redirect('/people/demo/doulists/all', link(20))],
            [following, '<h2>创建的豆列</h2>' + link(90)], ['/doulist/20/?start=0', item(200)]], short, 1);
        check(!await db.doulist.get(90), 'List category redirect crossed ownership boundaries');
        await run({}, [...emptyAPI(), [directory, redirect('https://accounts.douban.com/passport/login', '')]], 'login', 0);
        await run({}, [...emptyAPI(), [directory, redirect('/fallback', '<input type="password">')]], 'login', 0);
        await run({}, [['owned/0', new Response('<input type="password">')]], 'login', 0);
        await run({}, [['owned/0', Response.json({err: '请先登录'})]], 'login', 0);
        await run({}, [...emptyAPI(), [directory, '<h2>创建的豆列（2）</h2>' + link(20)],
            [owned, link(20)], [following, '<p>暂无豆列</p>'], ['/doulist/20/?start=0', item(200)]], short, 1);
        await run({}, [...emptyAPI(), [directory, '<h2>收藏的豆列</h2>' + link(3)],
            [owned, '<p>暂无豆列</p>'], [following, link(3)], ['/doulist/3/?start=0', item(13)]], short, 0);
        check((await db.doulist.get(3)).doulist.items_count === 2 && (await db.doulistItem.get(13)).version === 1,
            'An unverified short list replaced its previous contents');
        const many = Array.from({length: 300}, (_, i) => item(1000 + i));
        await run(both(0), [['owned/0', batch(1, list(7, 300))], ['following/0', batch(0)],
            ['/doulist/7/?start=0', many.join('')]], undefined, 1);
        check(await db.doulistItem.where({doulist: 7}).count() === 300, 'Large list lost rows at batch boundary');

        // Numeric membership IDs are independent of the subject and the optional add button.
        const numeric = id => item(id).replace('id="item', 'id="');
        const unavailable = id => '<div class="doulist-item" id="' + id +
            '"><div class="bd">啊，该内容你没有权限查看或已被作者删除。</div></div>';
        const tabs = '<div class="doulist-filter"><a class="can-play">可播放 (1)</a>' +
            '<a class="active" href="/doulist/401/">全部<span>(3)</span></a></div>';
        const metadata = '<div id="doulist-info"><div class="meta"><a href="/people/demo/?ck=private-owner">Demo</a>' +
            '<span class="time">2020-01-02 01:02:03创建 2022-02-02 02:02:02更新</span></div>' +
            '<div class="doulist-about">private-description</div><div class="doulist-cover">' +
            '<img src="https://img.doubanio.com/cover.jpg?ck=private-cover"></div></div>';
        const firstPage = '<div id="content">' + metadata + tabs + '<div class="article">' +
            numeric(2001) + unavailable(2002) + '<aside>' + numeric(2003) + '</aside>' +
            '<div class="comments">' + numeric(2004) + '</div><div class="doulist-item ad"></div></div>' +
            '<div class="paginator"><span class="thispage" data-total-page="2">1</span>' +
            '<link rel="next" href="?start=2&amp;sort=seq&amp;playable=0"></div></div>';
        const mixed = await run(both(1), [
            ['owned/0', batch(1, list(401))], ['following/0', batch(1, list(402, 1))],
            ['/doulist/401/?start=0', firstPage],
            ['/doulist/401/?start=2', tabs + legacy(2005, 'Sample').replace('item2005', '2005')],
            ['/doulist/402/?start=0', item(2006).replace('id="item2006"', 'data-doulist-item-id="2006"')]
        ], undefined, 2);
        const details = (await db.doulist.get(401)).doulist;
        check(details.items_count === 3 && details.owner.url === 'https://www.douban.com/people/demo/' &&
            details.desc === 'private-description' && details.cover_url === 'https://img.doubanio.com/cover.jpg' &&
            details.create_time === '2020-01-02 01:02:03' && details.update_time === '2022-02-02 02:02:02',
            'Lost web list metadata or used the filtered tab count');
        check((await db.doulistItem.get(2001)).item.can_view && (await db.doulistItem.get(2002)).item.title === '条目暂不可用' &&
            (await db.doulistItem.get(2005)).item.id === 90 && !await db.doulistItem.get(90) &&
            (await db.doulistItem.get(2006)).doulist === 402 && !await db.doulistItem.get(2003) &&
            !await db.doulistItem.get(2004), 'Membership, hidden entry or related content misidentified');
        check(mixed.events.some(e => e.key === 'doulistSaved' && e.data.list === 1 && e.data.page === 2 &&
            e.data.count === 3 && e.data.unavailable === 1) && mixed.events.some(e => e.key === 'doulistSummary' &&
            e.data.stored === 4 && e.data.unavailable === 1 && e.data.skipped === 0), 'Wrong list summary');
        await run(both(0), [['owned/0', batch(1, list(401, 3))], ['following/0', batch(0)],
            ['/doulist/401/?start=0', '<div id="doulist-info"></div>' + numeric(2001) + numeric(2002) + unavailable(2005)]
        ], undefined, 1);
        const preserved = (await db.doulistItem.get(2005)).item;
        check(!preserved.can_view && preserved.title === 'Sample' && preserved.comment === 'private-comment' &&
            (await db.doulistItem.get(2002)).item.can_view && (await db.doulist.get(401)).doulist.desc === details.desc,
            'A temporarily hidden entry or an incomplete header replaced saved details');

        const failures = await run(both(0), [
            ['owned/0', batch(3, list(401, 3), list(403, 1), list(404, 1))], ['following/0', batch(1, list(402, 1))],
            ['/doulist/401/?start=0', numeric(2001).replace('id="2001"', 'id="2001" data-item-id="2010"')],
            ['/doulist/403/?start=0', '<div class="article"></div>'],
            ['/doulist/404/?start=0', numeric(2011) + numeric(2012)], ['/doulist/402/?start=0', numeric(2006)]
        ], short, 1);
        check(failures.events.some(e => e.key === 'doulistItemInvalid' && e.data.list === 1) &&
            failures.events.some(e => e.key === 'doulistMarkup' && e.data.list === 2) &&
            failures.events.some(e => e.key === 'doulistCount' && e.data.list === 3 && e.data.count === 2 && e.data.total === 1) &&
            failures.events.some(e => e.key === 'doulistSummary' && e.data.discovered === 4 && e.data.skipped === 3 && e.data.stored === 1) &&
            (await db.doulist.get(401)).version === version - 1 && !await db.doulistItem.get(2011),
            'Failure details, list isolation or successful sibling list lost');

        const recovered = await run(both(0), [
            ['owned/0', batch(3, {id: null}, list(410, 1))], ['owned/2', batch(3, list(411, 1))],
            ['following/0', batch(0)], [directory, '<h2>创建的豆列 (3)</h2>' + link(412)],
            ['/doulist/410/?start=0', numeric(2100)], ['/doulist/411/?start=0', numeric(2101)],
            ['/doulist/412/?start=0', numeric(2102)]
        ], undefined, 3);
        check(recovered.events.some(e => e.key === 'doulistFallback' && e.data.count === 2 && e.data.total === 3),
            'Malformed directory row discarded other lists or broke the API offset');

        const catalog = Array.from({length: 34}, (_, i) => list(500 + i, 1));
        const complete = await run(both(17), [
            ['owned/0', batch(17, ...catalog.slice(0, 17))], ['following/0', batch(17, ...catalog.slice(17))],
            ...catalog.map(({id}, i) => ['/doulist/' + id + '/?start=0', numeric(5000 + i)])
        ], undefined, 34);
        check(complete.events.filter(e => e.key === 'doulistSaved').length === 34 &&
            complete.events.some(e => e.key === 'doulistSummary' && e.data.completion === 34 && e.data.stored === 34) &&
            (await db.doulist.get(516)).type === 'owned' && (await db.doulist.get(517)).type === 'following',
            'Numeric rows failed across created and followed lists');
    } finally {
        await db.delete();
    }
}
