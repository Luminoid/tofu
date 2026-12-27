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
const ITEM = '.status-item, .status-reshared-wrapper';
const QUOTE = '.status-real-wrapper, .reshared-status, .status-reshared';
const CARD = '.card, .subject-card, .status-card, .attachment-card, .subject-cover, .article-card';
const GALLERY = '.status-images, .status-image, .status-pics, .status-photos, .pics-wrapper, .topic-pics, ' +
    '.attachments .images, .attachments .pics, .photo-list, .photo-gallery, .pic-list';
const IMAGE_DATA = '[data-images], [data-photos], [data-pics]';
const ATTACHMENT = GALLERY + ', ' + IMAGE_DATA + ', .attachment, .attachments .photo, .attachments .pic';
const PREVIEW = /\/view\/status\/small\//i;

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

// Douban's desktop timeline puts the permalink and exact time in .actions,
// sometimes on separate elements. Never use the crawl time or a relative label.
export function statusTime(value, allowEpoch = true) {
    const raw = String(value ?? '').trim();
    if (allowEpoch && /^(?:\d{10}|\d{13})$/.test(raw)) {
        // Desktop Unix timestamps are absolute. Match Douban's UTC+8 dates.
        const ms = Number(raw) * (raw.length === 10 ? 1000 : 1);
        return new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
    }
    const match = raw.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?[ T](\d{1,2}):(\d\d)(?::(\d\d))?(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?$/);
    if (!match) return '';
    const [, year, month, day, hour, minute, second, offset] = match;
    const pad = n => n.padStart(2, '0');
    const date = year + '-' + pad(month) + '-' + pad(day);
    const clock = pad(hour) + ':' + minute + (second ? ':' + second : '');
    const parsed = new Date(date + 'T' + clock + 'Z');
    if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) return '';
    if (offset) return Number.isFinite(Date.parse(date + 'T' + clock + offset)) ? date + 'T' + clock + offset : '';
    return date + ' ' + clock;
}

function rowID(node) {
    return statusID(node?.dataset.sid) || statusID(node?.dataset.statusId) ||
        statusID(node?.id.match(/^status-(\d+)$/)?.[1]);
}

// Match only timeline permalinks. A card, comment or citation can link to
// another status that has no relation to the ID or timestamp of this entry.
function linkID(anchor, user) {
    const link = mediaLink(anchor?.getAttribute('href'));
    if (!link) return null;
    const url = new URL(link);
    if (!['www.douban.com', 'douban.com', 'm.douban.com'].includes(url.hostname)) return null;
    const match = url.pathname.match(/^\/(?:people\/([^/]+)\/)?status\/(\d+)\/?$/);
    if (user && match?.[1] && ![user.uid, String(user.id)].includes(match[1])) return null;
    return statusID(match?.[2]);
}

function metadata(row, user) {
    const own = node => !node.closest(CARD + ', .attachment, .status-saying, blockquote, .comment');
    const links = [...row.querySelectorAll('a[href*="/status/"]')].filter(own);
    const explicit = rowID(row) || rowID(row.querySelector('.status-item')) ||
        rowID(row.querySelector('.mod[data-sid], .mod[data-status-id]'));
    const action = links.find(node => node.closest('.actions, .created_at, .created-at, .lnk-time, time, [rel="bookmark"]') &&
        linkID(node, user) && (!explicit || linkID(node, user) === explicit));
    const permalink = action || links.find(node => explicit && linkID(node, user) === explicit);
    const id = explicit || linkID(permalink, user);
    const candidates = [permalink, ...row.querySelectorAll('.actions .created_at, .actions .created-at, .actions .lnk-time, ' +
        '.actions time, .actions[title], .actions [title], .actions [data-time]'), row,
        ...row.querySelectorAll('.created_at, .created-at, .lnk-time, .time, .timestamp, time, [data-time], ' +
        '[data-timestamp], [data-created-at], [data-created_at]')];
    const fields = ['datetime', 'title', 'data-time', 'data-timestamp', 'data-created-at', 'data-created_at'];
    for (const node of candidates) {
        if (!node || !own(node)) continue;
        const owner = node.closest('a[href*="/status/"]') || node.querySelector('a[href*="/status/"]');
        if (node !== row && owner && linkID(owner, user) !== id) continue;
        for (const element of node === row ? [row] : [node, node.parentElement, ...node.querySelectorAll('a, span, time')]) {
            for (const field of fields) {
                const date = statusTime(element?.getAttribute(field), field.startsWith('data-'));
                if (date) return {id, create_time: date};
            }
        }
        if (node !== row) {
            const date = statusTime(node.textContent, false);
            if (date) return {id, create_time: date};
        }
    }
    return {id, create_time: ''};
}

function imageURL(...values) {
    for (const value of values) {
        const url = mediaLink(typeof value === 'string' ? value : value?.url);
        if (url && (/\.(?:jpe?g|png|gif|webp|avif)$/i.test(url) || /\/view\/(?:photo|status)\//.test(url))) return url;
    }
}

// Only read declared gallery data. Never execute inline scripts or pull
// unrelated URLs from the text of a post.
function embeddedImages(row, add) {
    const sources = [...row.querySelectorAll(IMAGE_DATA + ', script[type="application/json"]')];
    if (row.matches(IMAGE_DATA)) sources.unshift(row);
    let expected = 0;
    for (const source of sources) {
        if (source.closest(CARD)) continue;
        const {images, photos, pics} = source.dataset;
        const script = source.matches('script');
        const raw = script ? source.textContent : images || photos || pics;
        if (!raw || raw.length > 1000000) continue;
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            if (!script) expected = Math.max(1, expected);
            continue;
        }
        const list = data?.images || data?.photos || data?.pics ||
            ((!script || source.closest(GALLERY)) && data);
        if (!Array.isArray(list)) continue;
        expected = Math.max(expected, list.length);
        for (const item of list) {
            const large = imageURL(item?.raw, item?.original, item?.large, item?.large_url, item?.url, item);
            const normal = imageURL(item?.normal, item?.thumb, item?.src) || large;
            add(normal, large);
        }
    }
    return expected;
}

function fullImage(element) {
    if (!element) return;
    const data = element.dataset;
    return imageURL(data.raw, data.rawUrl, data.original, data.originalUrl, data.originalSrc,
        data.large, data.largeUrl, data.origin, data.big, data.full);
}

function postImages(row) {
    const images = [];
    const seen = new Map();
    let preview;
    const galleries = [row, ...row.querySelectorAll(GALLERY)].filter(node => !node.closest(CARD));
    const gallery = galleries.some(node => node.matches(GALLERY));
    let expected = 0;
    for (const {dataset} of galleries) {
        expected = Math.max(expected, statusID(dataset.imagesCount || dataset.photosCount || dataset.picCount) || 0);
    }
    const add = (normal, large) => {
        normal ||= large;
        large ||= normal;
        if (!normal || PREVIEW.test(large)) return;
        // A thumbnail, its enclosing link and the structured gallery can
        // describe the same photo. Keep the explicitly supplied full URL.
        const key = large.replace(/\/view\/status\/(?:l|raw)\//, '/view/status/');
        const old = seen.get(key) || seen.get(normal);
        if (old) {
            if ((large !== normal && old.normal.url === old.large.url) || /\/view\/status\/raw\//.test(large)) {
                old.large.url = large;
            }
            return;
        }
        const image = {normal: {url: normal}, large: {url: large}};
        seen.set(normal, image);
        seen.set(key, image);
        images.push(image);
    };
    expected = Math.max(expected, embeddedImages(row, add));
    for (const node of row.querySelectorAll('img, a, [style], [data-src], [data-lazy-src], [data-origin], [data-original], ' +
        '[data-large], [data-raw], [data-url], [data-large-url], [data-original-url], [data-raw-url], ' +
        '[data-original-src], [data-full], [data-big]')) {
        const link = node.closest('a');
        const img = node.matches('img') ? node : node.querySelector('img');
        const background = node.style?.backgroundImage?.match(/url\(["']?([^"')]+)/i)?.[1];
        const large = fullImage(node) || fullImage(img) || fullImage(link) || imageURL(link?.getAttribute('href'));
        const normal = imageURL(img?.dataset.src, img?.dataset.lazySrc, node.dataset.src, node.dataset.lazySrc, node.dataset.url,
            background, img?.getAttribute('src')) || large;
        if (!normal) continue;
        if (node.closest(CARD) || (PREVIEW.test(normal) && (!large || PREVIEW.test(large)))) {
            if (PREVIEW.test(normal)) preview ||= normal;
            continue;
        }
        if (!node.closest(ATTACHMENT) && ![large, normal].some(url => url?.includes('/view/status/'))) continue;
        add(normal, large);
    }
    return {images, preview, minimum: Math.max(expected, gallery ? 1 : 0)};
}

function linkDetails(node) {
    const title = node?.textContent.trim();
    const anchor = node?.closest('a[href]') || node?.querySelector('a[href]');
    const url = mediaLink(anchor?.getAttribute('href'));
    return title && url ? {title, url} : null;
}

function extractPost(row, user) {
    row.querySelectorAll('style, .comments, .status-comments, .comment-item, .comments-items, .lite-comment-item')
        .forEach(child => child.remove());
    // A repost can wrap its original, or place it beside the outer .status-item.
    // Separate the two before looking up either post's ID, date or attachments.
    const inner = row.querySelector('.status-item');
    const nested = row.matches('.status-item') ? inner : inner?.querySelector('.status-item');
    const embedded = row.querySelector(QUOTE) || nested;
    embedded?.remove();
    row.querySelectorAll(QUOTE).forEach(child => child.remove());
    const quoted = embedded && user ? extractPost(embedded, null) : null;
    const {id, create_time} = metadata(row, user);
    row.querySelectorAll('.actions').forEach(child => child.remove());
    const {images, preview, minimum} = postImages(row);
    row.querySelectorAll('script').forEach(child => child.remove());
    const content = row.querySelector('.status-saying, blockquote, .status-content') ||
        row.querySelector('.content') || row.querySelector('.text') || (!user ? row.querySelector('p') : null);
    const title = row.querySelector('.card .title, .subject-card .title, .attachment .title, .title a');
    const topic = linkDetails(row.querySelector('a[href*="/gallery/topic/"], a[href*="/topic/"]'));
    const card = title?.matches('a[href*="/topic/"]') ? null : linkDetails(title);
    if (card && preview) card.image = {normal: {url: preview}};
    const text = content?.textContent.trim() || (!card && title?.textContent.trim()) || '';
    const activity = row.querySelector('.activity')?.textContent.trim() || '';
    const actor = row.querySelector('.lnk-people, .author a, .user-name, .hd a[href*="/people/"]');
    const author = user ? {id: user.id, uid: user.uid || String(user.id), name: user.name || '',
        avatar: mediaLink(user.avatar), url: SITE + profilePath(user).replace(/statuses$/, '')} :
        {name: actor?.textContent.trim() || '', url: mediaLink(actor?.getAttribute('href'))};
    const isQuote = !!embedded || row.matches('.status-reshared-wrapper') || !!row.querySelector('.status-reshared-wrapper');
    const issues = {time: !create_time, images: images.length < minimum || !!quoted?.issues.images,
        quote: isQuote && (!quoted?.status || quoted.issues.images)};
    if (issues.images) issues.minimumImages = quoted?.issues.minimumImages || minimum;
    if (!text && !activity && !images.length && !card && !topic && !quoted?.status) return {id, issues};
    const status = {author, activity, images, text, create_time};
    if (id) status.id = String(id);
    if (card) status.card = card;
    if (topic) status.topic = topic;
    if (quoted?.status) status.reshared_status = quoted.status;
    if (user) status.sharing_url = author.url + 'status/' + id + '/';
    return {id, status, issues};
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
    const nodes = [...stream.querySelectorAll(ITEM)].filter(node => !node.parentElement?.closest(ITEM));
    const rows = [];
    const issues = new Map();
    const paired = new Set();
    let unidentified = false;
    for (const node of nodes) {
        if (paired.has(node.closest(QUOTE))) continue;
        const copy = node.cloneNode(true);
        // Some layouts place the original wrapper immediately after the
        // repost wrapper. Pair only explicit siblings, never another item.
        const sibling = node.nextElementSibling;
        if (node.matches('.status-reshared-wrapper') && !node.querySelector(QUOTE) && sibling?.matches(QUOTE)) {
            paired.add(sibling);
            copy.append(sibling.cloneNode(true));
        }
        const result = extractPost(copy, user);
        const {id, status} = result;
        if (!id) {
            unidentified = true;
            continue;
        }
        if (status) rows.push({id, status, created: Date.now(), fromWeb: true});
        if (!status || Object.values(result.issues).some(Boolean)) issues.set(id, result.issues);
    }
    const pager = doc.querySelector('.paginator');
    const current = statusID(pager?.querySelector('.thispage')?.textContent.trim());
    const last = statusID(pager?.querySelector('.thispage')?.dataset.totalPage);
    const base = new URL(profilePath(user), SITE);
    const next = pager?.querySelector('.next a, a.next, a[rel="next"]') || doc.querySelector('a[rel="next"]');
    const number = pageNumber(next?.getAttribute('href'), base, user);
    const following = number === page + 1 || last > page ||
        [...pager?.querySelectorAll('a[href]') || []].some(a => pageNumber(a.getAttribute('href'), base, user) === page + 1);
    const unrecoverable = !nodes.length || unidentified || !!(current && current !== page) ||
        !!(next && number !== page + 1 && !following);
    return {rows, following, invalid: unrecoverable || !!issues.size,
        unrecoverable, repair: [...issues.keys()], issues};
}
