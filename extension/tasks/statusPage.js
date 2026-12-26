import TaskError from '../services/TaskError.js';

export function statusID(value) {
    if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function profilePath(user) {
    const uid = /^[\w-][\w.-]*$/.test(user.uid || '') ? user.uid : user.id;
    return '/people/' + encodeURIComponent(uid) + '/statuses';
}

const SITE = 'https://www.douban.com';

function mediaLink(value) {
    if (!value) return null;
    try {
        const url = new URL(value, SITE);
        if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password ||
            !/(^|\.)douban(io)?\.com$/.test(url.hostname)) return null;
        url.protocol = 'https:';
        url.search = url.hash = '';
        return url.href;
    } catch {
        return null;
    }
}

function extractPost(node, user) {
    // Embedded posts and replies must not count as separate timeline entries.
    const row = node.cloneNode(true);
    const quoted = row.querySelector('.status-real-wrapper, .reshared-status');
    const quote = quoted?.querySelector('.status-saying, blockquote, .status-content, .content, .text')?.textContent.trim();
    quoted?.remove();
    row.querySelectorAll('script, style, .comments, .status-comments, .actions, .status-item').forEach(child => child.remove());
    const time = row.querySelector('.created_at, .lnk-time, time');
    const permalink = time?.closest('a[href]') || time?.querySelector('a[href]') ||
        row.querySelector('a[href*="/status/"]');
    const id = statusID(row.dataset.sid) || statusID(row.id.match(/^status-(\d+)$/)?.[1]) ||
        statusID(permalink?.getAttribute('href')?.match(/\/status\/(\d+)\/?(?:[?#]|$)/)?.[1]);
    if (!id) return null;
    const content = row.querySelector('.status-saying, blockquote, .status-content') ||
        row.querySelector('.content') || row.querySelector('.text');
    const text = content?.textContent.trim() || '';
    const activity = row.querySelector('.activity')?.textContent.trim() || '';
    const card = row.querySelector('.card .title, .subject-card .title, .attachment .title, .title a');
    const title = card?.textContent.trim();
    const lines = [text, title && !text.includes(title) ? title : '', quote ? '//' + quote : ''].filter(Boolean);
    const images = [];
    for (const image of row.querySelectorAll('.status-images img, .pics-wrapper img, .topic-pics img, .attachments .photo img')) {
        const normal = mediaLink(image.getAttribute('data-src') || image.getAttribute('src'));
        const large = mediaLink(image.getAttribute('data-original')) || normal;
        if (normal) images.push({normal: {url: normal}, large: {url: large}});
    }
    if (!lines.length && !activity && !images.length) return null;
    const author = {id: user.id, uid: user.uid || String(user.id), name: user.name || '',
        avatar: mediaLink(user.avatar), url: SITE + profilePath(user).replace(/statuses$/, '')};
    const status = {
        id: String(id), author, activity, images, text: lines.join('\n'),
        sharing_url: author.url + 'status/' + id + '/',
        create_time: time?.title || time?.getAttribute('datetime') || time?.textContent.trim() || ''
    };
    const url = mediaLink(card?.closest('a')?.getAttribute('href') || card?.querySelector('a')?.getAttribute('href'));
    if (title && url) status.card = {title, url};
    return {id, status, created: Date.now(), fromWeb: true};
}

// Only page numbers can influence the next request. Never follow arbitrary
// hyperlinks, use the fetched document's base URL or forward a session token.
function pageNumber(href, base, user) {
    if (!href) return null;
    try {
        const target = new URL(href, base);
        const path = target.pathname.replace(/\/$/, '');
        if (target.username || target.password || target.origin !== SITE ||
            (path !== base.pathname && path !== profilePath({id: user.id}))) return null;
        return statusID(target.searchParams.get('p'));
    } catch {
        return null;
    }
}

export function readStatusPage(doc, user, page) {
    if (doc.querySelector('input[type=password], #captcha_image, #captcha_solution')) {
        throw new TaskError('请先在豆瓣确认登录或完成验证。', {stage: 'parse', code: 'login', page});
    }
    const stream = doc.querySelector('.stream-items, #statuses, .statuses') || doc.querySelector('#content .article') || doc;
    const nodes = [...stream.querySelectorAll('.status-item')].filter(row =>
        !row.parentElement.closest('.status-item, .status-real-wrapper, .reshared-status'));
    const rows = nodes.map(row => extractPost(row, user)).filter(Boolean);
    const pager = doc.querySelector('.paginator');
    const current = statusID(pager?.querySelector('.thispage')?.textContent.trim());
    const last = statusID(pager?.querySelector('.thispage')?.dataset.totalPage);
    const base = new URL(profilePath(user), SITE);
    const next = pager?.querySelector('.next a, a.next, a[rel="next"]') || doc.querySelector('a[rel="next"]');
    const number = pageNumber(next?.getAttribute('href'), base, user);
    const following = number === page + 1 || last > page ||
        [...pager?.querySelectorAll('a[href]') || []].some(a => pageNumber(a.getAttribute('href'), base, user) === page + 1);
    return {
        rows, following,
        invalid: !nodes.length || rows.length !== nodes.length || (current && current !== page) ||
            (next && number !== page + 1 && !following)
    };
}
