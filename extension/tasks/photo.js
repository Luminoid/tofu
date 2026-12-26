'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';

const SITE = 'https://www.douban.com';
const PAGE_SIZE = 50;

function integer(value) {
    if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(value)) return null;
    return Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

function incomplete(message, context) {
    return new TaskError(message, {code: 'photoIncomplete', stage: 'parse', ...context});
}

// Only carry recognized IDs and offsets to subsequent requests. An album
// page may contain unrelated links, a <base> tag or private query fields.
function pageLink(value, base = SITE) {
    if (!value) return null;
    try {
        const url = new URL(value, base);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
            !['www.douban.com', 'douban.com', 'm.douban.com'].includes(url.hostname)) return null;
        return url;
    } catch {
        return null;
    }
}

function imageLink(image) {
    const value = image?.getAttribute('data-src') || image?.getAttribute('src');
    if (value) {
        try {
            const url = new URL(value, SITE);
            if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port &&
                /(^|\.)douban(io)?\.com$/.test(url.hostname)) {
                url.protocol = 'https:';
                url.hash = '';
                url.searchParams.delete('ck');
                return url.href;
            }
        } catch {}
    }
    throw incomplete('无法识别照片地址。');
}

function nextOffset(doc, url, page, start, size, expected) {
    const pager = doc.querySelector('.paginator');
    const current = pager?.querySelector('.thispage');
    const last = current?.dataset.totalPage;
    const next = pager?.querySelector('.next a, a.next, a[rel="next"]') || doc.querySelector('a[rel="next"]');
    if ((current?.textContent.trim() && integer(current.textContent.trim()) !== page) ||
        (last !== undefined && integer(last) < page)) throw incomplete('相册页码异常。');
    if (next) {
        const target = pageLink(next.getAttribute('href'), url);
        const offset = integer(target?.searchParams.get('m_start') ?? target?.searchParams.get('start'));
        if (!target || target.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '') ||
            offset <= start || offset > start + size) throw incomplete('相册的下一页地址无效。');
        return offset;
    }
    // An older page can omit a next link. Use the actual number returned,
    // since the site may serve fewer photos per page than in older versions.
    if (page < integer(last) || start + size < expected) return start + size;
    return null;
}

function update(row, key, value, version) {
    const previous = row?.[key];
    const result = {...row, [key]: value, version};
    if (previous && JSON.stringify(previous) !== JSON.stringify(value)) {
        result.history = {...row.history, [row.version]: previous};
    }
    return result;
}

export default class Photo extends Task {
    get name() {
        return '相册';
    }

    async request(url, page) {
        try {
            const response = await this.fetch(url.href);
            const status = response.status;
            if ([401, 403, 429].includes(status)) {
                throw new TaskError('请在豆瓣确认登录或稍后重试。', {code: 'login', status});
            }
            if (status === 404 || status === 410) throw incomplete('相册或照片暂不可用。', {status});
            if (status !== 200) throw new TaskError('读取相册失败。', {code: 'http', status});
            if (response.redirected) {
                const final = new URL(response.url);
                if (final.origin !== url.origin || final.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '')) {
                    throw new TaskError('相册页面已跳转，请确认登录后再试。', {code: 'response'});
                }
            }
            return await response.text();
        } catch (error) {
            throw TaskError.annotate(error, {stage: 'fetch', page});
        }
    }

    async document(url, page) {
        const html = await this.request(url, page);
        const doc = this.parseHTML(html, url.href);
        if (doc.querySelector('input[type="password"], #captcha_image, #captcha_solution')) {
            throw new TaskError('请在豆瓣确认登录或完成验证后重试。', {code: 'login', stage: 'parse', page});
        }
        return doc;
    }

    async readAlbum(album, id) {
        const original = pageLink(album.url);
        const expected = integer(album.photos_count);
        if (integer(original?.pathname.match(/^\/photos\/album\/(\d+)\/?$/)?.[1]) !== id ||
            (album.photos_count != null && expected === null)) throw incomplete('无法识别相册信息。');
        const url = new URL('/photos/album/' + id + '/', SITE);
        const previous = await this.storage.album.get(id);
        const photos = new Map();
        let start = 0;
        let page = 0;
        do {
            url.searchParams.set('m_start', start);
            const doc = await this.document(url, ++page);
            try {
                const links = doc.querySelectorAll('.photolst_photo');
                if (!links.length && (page > 1 || expected !== 0 ||
                    (!doc.querySelector('.photolst') && !/(?:没有|暂无|还没).{0,8}照片/.test(doc.body.textContent)))) {
                    throw incomplete('未能确认相册页的照片。');
                }
                for (const anchor of links) {
                    const target = pageLink(anchor.getAttribute('href'), url);
                    const photoID = integer(target?.pathname.match(/^\/photos\/photo\/(\d+)\/?$/)?.[1]);
                    if (!photoID || photos.has(photoID)) throw incomplete('照片编号缺失或重复。');
                    const cover = imageLink(anchor.querySelector('img'));
                    const photoURL = new URL('/photos/photo/' + photoID + '/', SITE);
                    const old = await this.storage.photo.get(photoID);
                    if (old?.version === this.jobId && old.album !== id) throw incomplete('多个相册返回了同一张照片。');
                    let raw;
                    if (album.privacy === 'public') {
                        raw = cover.replace('/m/', '/l/');
                    } else if (old?.album === id && previous?.album.privacy === album.privacy &&
                        old.photo.cover === cover && old.photo.raw && old.photo.raw !== cover) {
                        raw = old.photo.raw;
                    } else {
                        const detail = await this.document(photoURL, page);
                        raw = imageLink(detail.querySelector('.mainphoto > img'));
                    }
                    const photo = {url: photoURL.href, cover, raw, description: anchor.title};
                    photos.set(photoID, update({...old, id: photoID, album: id}, 'photo', photo, this.jobId));
                }
                start = nextOffset(doc, url, page, start, links.length, expected);
                if (start !== null && !links.length) throw incomplete('相册缺少照片。');
            } catch (error) {
                throw TaskError.annotate(error, {page});
            }
        } while (start !== null);
        if (expected !== null && photos.size !== expected) throw incomplete('照片数量与相册不一致。', {page});
        const details = {...album, url: url.origin + url.pathname, photos_count: photos.size};
        const row = update(previous || {id}, 'album', details, this.jobId);

        // No partially scanned album can replace a previous complete one.
        // Refresh visibility on every pass, even for an unchanged description.
        const db = this.storage;
        try {
            await db.transaction('rw', db.album, db.photo, async () => {
                if (photos.size) await db.photo.bulkPut([...photos.values()]);
                await db.album.put(row);
            });
        } catch (error) {
            throw TaskError.annotate(error, {stage: 'save', page});
        }
    }

    async run() {
        const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + this.targetUser.id + '/photo_albums');
        url.search = new URLSearchParams({count: PAGE_SIZE, ck: this.session.cookies.ck, for_mobile: 1});
        this.total = integer(this.targetUser.photo_albums_count) ?? 0;
        const seen = new Set();
        let expected, first;
        let page = 0;
        let start = 0;
        do {
            url.searchParams.set('start', start);
            const text = await this.request(url, ++page);
            let data;
            try {
                data = JSON.parse(text);
            } catch {
                throw new TaskError('相册列表格式异常。', {code: 'response', stage: 'parse', page});
            }
            const albums = data?.photo_albums;
            const total = integer(data?.total);
            if (!Array.isArray(albums) || total === null || start + albums.length > total || data.err || data.error ||
                (expected !== undefined && total !== expected)) throw incomplete('无法确认相册列表。', {page});
            expected = total;
            this.total = Math.max(this.total, total);
            if (!albums.length && start < total) throw incomplete('相册列表提前结束。', {page});
            for (const album of albums) {
                const id = integer(album?.id);
                if (!id || seen.has(id)) throw incomplete('相册编号缺失或重复。', {page});
                seen.add(id);
                try {
                    await this.readAlbum(album, id);
                    this.step();
                } catch (error) {
                    const details = TaskError.diagnostic(error);
                    if (details.code !== 'photoIncomplete') throw error;
                    first ??= {...details, page: details.page ?? page};
                }
            }
            start += albums.length;
        } while (start < expected);

        if (first || this.completion !== this.total || seen.size !== expected) {
            throw incomplete('本次完成 ' + this.completion + ' / ' + this.total + ' 个相册，未能确认全部照片。请检查后继续。',
                first || {page});
        }
        await this.storage.table('version').put({table: 'photo', version: this.jobId, updated: Date.now()});
    }
}
