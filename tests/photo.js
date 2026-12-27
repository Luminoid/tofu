// Offline album pages and real IndexedDB transactions on the browser fixture.
import Photo from '/tasks/photo.js';
import Storage from '/storage.js';
import TaskError from '/services/TaskError.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const album = (id, count, privacy = 'public') => ({
    id: String(id), title: 'Album ' + id, description: 'private-album', photos_count: count,
    url: 'https://www.douban.com/photos/album/' + id + '/?ck=private-query', privacy
});
const list = (total, ...albums) => Response.json({total, photo_albums: albums});
const picture = id => '<a class="photolst_photo" title="private-description" href="/photos/photo/' + id +
    '/?ck=private-query"><img src="https://img.doubanio.com/view/photo/m/' + id + '.jpg"></a>';
const html = (children, pager = '') => new Response('<div class="photolst">' + children + '</div>' + pager);
const next = '<div class="paginator"><span class="thispage" data-total-page="2">1</span>' +
    '<span class="next"><a href="?m_start=1&amp;ck=private-query">下一页</a></span></div>';
const detail = () => new Response('<div class="mainphoto"><img src="https://img.doubanio.com/view/photo/l/full.jpg"></div>');
const absent = () => new Response('', {status: 404});
const profile = content => new Response('<div id="content"><div class="article">' + content + '</div></div>');
const albumLink = (id, count) => '<div class="albumlst"><a href="/photos/album/' + id +
    '/?ck=private-query">Recovered album</a>' + count + ' 张照片</div>';
const noList = () => ['profile', profile('暂无相册')];

export async function checkPhoto() {
    const db = new Storage(96).local;
    const versions = db.table('version');
    let version = 0;
    async function run(total, responses, code, completed = 0) {
        const task = new Photo();
        const events = [];
        const previous = (await versions.get('photo'))?.version;
        task.init(async resource => {
            const url = new URL(resource);
            let key;
            if (url.origin === 'https://m.douban.com') {
                check(url.pathname === '/rexxar/api/v2/user/96/photo_albums', 'Unexpected album list URL');
                key = 'list/' + url.searchParams.get('start');
            } else {
                check(url.origin === 'https://www.douban.com' && !url.searchParams.has('ck'), 'Forwarded an unsafe photo link');
                key = url.pathname === '/people/96/photos' ? 'profile' + url.search :
                    url.pathname.slice('/photos/'.length) + (url.searchParams.get('m_start') || url.searchParams.get('start') || '');
            }
            const [expected, response] = responses.shift() || [];
            check(key === expected, 'Unexpected album request ' + key + ' instead of ' + expected);
            return response;
        }, {event: (...event) => events.push(event)}, ++version, {cookies: {ck: 'fixture'}}, db, {id: 96, photo_albums_count: total}, false);
        let failure;
        try {
            await task.run();
        } catch (error) {
            failure = TaskError.diagnostic(error);
            if (!code || code !== failure.code) throw error;
        }
        check(!responses.length && failure?.code === code && task.completion === completed,
            'Incorrect photo progress or missing failure ' + code);
        check((await versions.get('photo'))?.version === (code ? previous : version), 'Published a partial photo version');
        check(!JSON.stringify({failure, events}).includes('private-'), 'Private details leaked into album diagnostics');
        task.events = events.map(event => event[0]);
        return task;
    }

    try {
        const first = await run(2, [
            ['list/0', list(2, album(1, 2))], ['album/1/0', html(picture(11), next)], ['album/1/1', html(picture(12))],
            ['list/1', list(2, album(2, 0))], ['album/2/0', html('')]
        ], undefined, 2);
        check(first.total === 2 && await db.album.count() === 2 && await db.photo.count() === 2,
            'The album list was truncated or photos were lost');
        const original = await db.album.get(1);
        const saved = await db.photo.get(11);
        check(!original.album.url.includes('private-query') && saved.photo.raw.endsWith('/l/11.jpg') &&
            !saved.photo.url.includes('private-query'), 'Unexpected photo URL');

        await run(2, [['list/0', list(2, album(1, 1))], ['album/1/0', absent()], ['list/1', list(2)],
            ['profile', profile('')]], 'photoIncomplete');
        await run(2, [['list/0', list(1, album(2, 0))], ['album/2/0', html('')],
            ['profile', profile(albumLink(2, 0))]], 'photoIncomplete', 1);
        await run(2, [['list/0', list(2, album(2, 0))], ['album/2/0', html('')],
            ['list/1', list(2, album(2, 0))], noList()], 'photoIncomplete', 1);
        await run(2, [['list/0', list(2, album(1, 1), album(2, 0))],
            ['album/1/0', absent()], ['album/2/0', html('')], noList()], 'photoIncomplete', 1);
        await run(1, [['list/0', list(1, album(1, 2))], ['album/1/0', html(picture(13), next)],
            ['album/1/1', html(picture(13))], noList()], 'photoIncomplete');
        await run(1, [['list/0', list(1, album(1, 2))], ['album/1/0', html(picture(13))],
            ['album/1/1', html('')], noList()], 'photoIncomplete');
        await run(1, [['list/0', list(1, album(1, 1, 'private'))], ['album/1/0', html(picture(11))],
            ['photo/11/', absent()], noList()], 'photoIncomplete');
        await run(1, [['list/0', list(1, album(1, 1))], ['album/1/0', new Response('<input type="password">')]], 'login');
        await run(1, [['list/0', list(1, album(1, 1))], ['album/1/0', new Response('', {status: 503})]], 'http');
        await run(1, [['list/0', list(1, album(1, 1))], ['album/1/0', html(picture(13), next.replace('?m_start', 'https://invalid.example/?m_start'))], noList()], 'photoIncomplete');
        const fail = () => { throw new DOMException('private-storage', 'QuotaExceededError'); };
        db.album.hook('updating', fail);
        try {
            await run(1, [['list/0', list(1, album(1, 1))], ['album/1/0', html(picture(13))]], 'quota');
        } finally {
            db.album.hook('updating').unsubscribe(fail);
        }
        check(!await db.photo.get(13) && (await db.album.get(1)).version === original.version &&
            (await db.photo.get(11)).version === saved.version, 'Lost or overwrote a complete album after a failed page');

        await run(1, [['list/0', list(1, album(1, 1, 'private'))], ['album/1/0', html(picture(11))],
            ['photo/11/', detail()]], undefined, 1);
        const updated = await db.album.get(1);
        check(updated.album.privacy === 'private' && updated.history[original.version].privacy === 'public' &&
            (await db.photo.get(11)).photo.raw.endsWith('/l/full.jpg') && await db.photo.get(12),
            'Privacy-only update was missed or the historical copy was replaced');
        await run(2, [['list/0', list(1, album(2, 0))], ['album/2/0', html('')],
            ['profile', profile(albumLink(2, 0) + next.replace('m_start', 'start'))],
            ['profile?start=1', profile(albumLink(3, 2) + '<aside class="aside">' + albumLink(4, 0) + '</aside>')],
            ['album/3/0', html(picture(31).replace(' src=', ' data-original='), next.replace('m_start', 'start'))],
            ['photo/31/', detail()], ['album/3/1', html(picture(32))], ['photo/32/', detail()]], undefined, 2);
        const fallback = (await db.album.get(3)).album;
        check(fallback.privacy === 'unknown' && fallback.photos_count === 2 && fallback.cover_url &&
            !fallback.url.includes('private-query') && !await db.album.get(4), 'Unverified album exposed or missing');
        await run(2, [['list/0', list(1, album(2, 0))], ['album/2/0', html('')],
            ['profile', profile('<input type="password">')]], 'login', 1);

        const directory = () => ['profile', profile('<div class="albumlst"><a class="album_photo" ' +
            'href="/photos/album/4/?ck=private-query"><img class="album" alt="Gallery"></a>' +
            '<div class="album_info">共 1 张照片</div></div>' + albumLink(5, 0))];
        const restored = await run(2, [['list/0', Response.json({total: 2, albums: []})], directory(),
            ['album/4/0', html(picture(41))], ['photo/41/', detail()], ['album/5/0', html('')]], undefined, 2);
        check(restored.events.join() === 'photoListInvalid,photoFallback' && (await db.album.get(4)).album.title === 'Gallery' &&
            (await db.album.get(4)).album.privacy === 'unknown', 'Malformed album index prevented profile recovery');
        const badMetadata = await run(2, [['list/0', list(2, {...album(4, 1), url: 'https://invalid.example/private-album'},
            {...album(5, 0), photos_count: 'bad'})], directory(), ['album/4/0', html(picture(41))], ['album/5/0', html('')]], undefined, 2);
        check(badMetadata.events.includes('photoMetadata') && (await db.album.get(4)).album.privacy === 'unknown',
            'Unverified mobile metadata suppressed or published a web album');
        await run(2, [['list/0', list(2, album(5, 0), album(4, 1))], ['album/5/0', html('')], ['album/4/0', absent()],
            directory(), ['album/4/0', html(picture(41))]], undefined, 2);
        const intact = (await db.album.get(4)).version;
        await run(2, [['list/0', list(2, {id: 'private-missing'}, {...album(4, 1), owner: {id: 123}})],
            ['profile', profile('<div>Unknown layout</div>')]], 'photoIncomplete');
        await run(1, [['list/0', list(0)], ['profile', profile('<div class="albumlst"><a href="/photos/album/4/">Gallery</a></div>')],
            ['album/4/0', html(picture(41))]], 'photoIncomplete');
        check((await db.album.get(4)).version === intact, 'Unverified album overwrote a complete copy');
        await run(undefined, [['list/0', list(0)], ['profile', profile(albumLink(5, 0))], ['album/5/0', html('')]], undefined, 1);
        await run(2, [['list/0', new Response('<title>安全验证</title>')]], 'login');
        await run(2, [['list/0', Response.json({err: '请登录'})]], 'login');
        await run(2, [['list/0', new Response('', {status: 503})]], 'http');
        await run(undefined, [['list/0', Response.json({total: 2})], ['profile', profile(albumLink(5, 0))],
            ['album/5/0', html('')]], 'photoIncomplete', 1);
        await run(0, [['list/0', list(0)], noList()]);
    } finally {
        await db.delete();
    }
}
