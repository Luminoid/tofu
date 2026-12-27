'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {count as integer, checkAPI, checkPage, profileNames, profilePages, verificationURL} from './profilePages.js';

const SITE = 'https://www.douban.com';
const PAGE_SIZE = 50;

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

function albumID(value, base) {
    return integer(pageLink(value, base)?.pathname.match(/^\/photos\/album\/(\d+)\/?$/)?.[1]);
}

function photoCount(item) {
    const explicit = integer(item?.dataset.photosCount);
    if (explicit !== null) return explicit;
    const numbers = [...(item?.textContent || '').matchAll(/(\d+)\s*张(?:照片|图片)?/g)];
    if (numbers.length === 1) return integer(numbers[0][1]);
    return null;
}

function imageLink(image) {
    const value = image?.getAttribute('data-src') || image?.getAttribute('data-original') ||
        image?.getAttribute('data-lazy-src') || image?.getAttribute('src');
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
    const next = pager?.querySelector('.next a, a.next, a[rel="next"], .thispage + a') || doc.querySelector('a[rel="next"]');
    if ((current?.textContent.trim() && integer(current.textContent.trim()) !== page) ||
        (last !== undefined && integer(last) < page)) throw incomplete('相册页码异常。');
    if (next) {
        const target = pageLink(next.getAttribute('href'), url);
        const offset = integer(target?.searchParams.get('m_start') ?? target?.searchParams.get('start'));
        if (!target || target.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '') ||
            offset <= start || offset > start + size) throw incomplete('相册的下一页地址无效。');
        return {offset, key: target.searchParams.has('m_start') ? 'm_start' : 'start'};
    }
    // An older page can omit a next link. Use the actual number returned,
    // since the site may serve fewer photos per page than in older versions.
    if (page < integer(last) || start + size < expected) {
        return {offset: start + size, key: url.searchParams.has('start') ? 'start' : 'm_start'};
    }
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
            if ([401, 403, 418, 429].includes(status) || verificationURL(response.url)) {
                throw new TaskError('请在豆瓣确认登录或稍后重试。', {code: 'login', status});
            }
            if (status === 404 || status === 410) throw incomplete('相册或照片暂不可用。', {status});
            if (status !== 200) throw new TaskError('读取相册失败。', {code: 'http', status});
            if (response.redirected) {
                const final = new URL(response.url);
                if (final.origin !== url.origin || final.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '')) {
                    throw incomplete('相册页面地址不符。', {status});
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
        checkPage(doc, page);
        return doc;
    }

    async readAlbum(album, id) {
        let expected = integer(album.photos_count);
        const url = new URL('/photos/album/' + id + '/', SITE);
        const previous = await this.storage.album.get(id);
        const photos = new Map();
        let next = {offset: 0, key: 'm_start'};
        let page = 0;
        do {
            url.search = new URLSearchParams({[next.key]: next.offset});
            const doc = await this.document(url, ++page);
            try {
                const declared = photoCount(doc.querySelector('.album-info, .photolst[data-photos-count]')) ??
                    photoCount(doc.querySelector('#content h1, h1'));
                if (declared !== null && expected !== null && expected !== declared) {
                    throw incomplete('相册页与列表的照片数不符。');
                }
                expected ??= declared;
                if (expected === null && /(?:没有|暂无|还没).{0,8}照片/.test(doc.querySelector('.photolst')?.textContent || '')) expected = 0;
                const links = doc.querySelectorAll('a.photolst_photo, .photolst_photo a[href], ' +
                    '.photolst a[href*="/photos/photo/"]:has(img), .photo-item a[href*="/photos/photo/"]:has(img)');
                if (!links.length && (page > 1 || expected !== 0 ||
                    (!doc.querySelector('.photolst') && !/(?:没有|暂无|还没).{0,8}照片/.test(doc.body.textContent)))) {
                    throw incomplete('未能确认相册页的照片。');
                }
                const before = photos.size;
                for (const anchor of links) {
                    const target = pageLink(anchor.getAttribute('href'), url);
                    const photoID = integer(target?.pathname.match(/^\/photos\/photo\/(\d+)\/?$/)?.[1]);
                    if (!photoID) throw incomplete('照片编号缺失。');
                    if (photos.has(photoID)) continue;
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
                        raw = imageLink(detail.querySelector('.mainphoto img, #mainpic img, img#photo'));
                    }
                    const photo = {url: photoURL.href, cover, raw, description: anchor.title ||
                        anchor.closest('.photolst_photo, .photo-item')?.querySelector('.description')?.textContent.trim() || ''};
                    photos.set(photoID, update({...old, id: photoID, album: id}, 'photo', photo, this.jobId));
                }
                next = nextOffset(doc, url, page, next.offset, links.length, expected);
                if ((links.length || next) && photos.size === before) throw incomplete('照片页为空或重复。');
            } catch (error) {
                throw TaskError.annotate(error, {page});
            }
        } while (next !== null);
        // A shorter preview without a count is not proof of a complete album.
        if (expected === null || photos.size !== expected) throw incomplete('未能确认相册照片数量。', {page});
        const details = {...album, url: url.origin + url.pathname, photos_count: photos.size};
        if (!details.cover_url) details.cover_url = photos.values().next().value?.photo.cover || '';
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

    async saveAlbum(album, id, page) {
        try {
            await this.readAlbum(album, id);
            this.saved.add(id);
            this.errors.delete(id);
            this.step();
        } catch (error) {
            const details = TaskError.diagnostic(error);
            if (details.code !== 'photoIncomplete') throw error;
            this.errors.set(id, {...details, page: details.page ?? page});
            this.logger?.event?.('photoCountMismatch', {page: details.page ?? page, status: details.status});
        }
    }

    async readList() {
        const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + this.targetUser.id + '/photo_albums');
        url.search = new URLSearchParams({count: PAGE_SIZE, ck: this.session.cookies.ck, for_mobile: 1});
        const owners = profileNames(this.targetUser);
        let expected;
        let start = 0;
        for (let page = 1; ; page++) {
            url.searchParams.set('start', start);
            const text = await this.request(url, page);
            let data;
            try {
                data = JSON.parse(text);
            } catch {
                checkPage(this.parseHTML(text, url.href), page);
                throw incomplete('相册列表格式异常。', {page});
            }
            checkAPI(data, page);
            const albums = data?.photo_albums;
            const total = integer(data?.total);
            if (total !== null && !data.err && !data.error) this.total = Math.max(this.total, total);
            if (!Array.isArray(albums) || total === null || start + albums.length > total || data.err || data.error ||
                (expected !== undefined && total !== expected)) throw incomplete('无法确认相册列表。', {page});
            expected = total;
            if (!albums.length && start < total) throw incomplete('相册列表提前结束。', {page});
            let invalid = 0;
            for (const album of albums) {
                const id = integer(album?.id);
                const owner = album?.owner?.id ?? album?.owner?.uid;
                if (!id || this.observed.has(id) || (owner != null && !owners.has(String(owner)))) {
                    invalid++;
                    continue;
                }
                // Do not let an invalid mobile URL or count suppress a later
                // verified web copy. Only a committed album is safe to skip.
                this.observed.add(id);
                if (albumID(album.url) !== id || (album.photos_count != null && integer(album.photos_count) === null)) {
                    invalid++;
                    continue;
                }
                this.counts.set(id, integer(album.photos_count));
                await this.saveAlbum(album, id, page);
            }
            if (invalid) this.logger?.event?.('photoMetadata', {page, count: invalid});
            start += albums.length;
            if (start >= total) return;
            if (invalid === albums.length) throw incomplete('相册列表缺少有效编号或重复。', {page});
        }
    }

    async supplement() {
        this.logger?.event?.('photoFallback', {completion: this.completion, total: this.total});
        const visited = new Set();
        for await (const {area, url, page} of profilePages(this, SITE, 'photos', incomplete)) {
            const albums = new Map();
            for (const a of area.querySelectorAll('a.album_photo, a[href*="/photos/album/"]')) {
                if (a.closest('aside, .aside, .paginator, .recommend, nav, footer')) continue;
                const id = albumID(a.getAttribute('href'), url);
                if (!id) {
                    if (a.matches('.album_photo')) throw incomplete('无法确认个人相册编号。', {page});
                    continue;
                }
                const item = a.closest('.album-item, .album, li, .item, .albumlst_item, .albumlst') || a.parentElement;
                const album = albums.get(id) || {id: String(id), url: SITE + '/photos/album/' + id + '/',
                    privacy: 'unknown'};
                const title = a.title || a.querySelector('img')?.alt || a.textContent.trim();
                if (title) album.title = title;
                const count = photoCount(item.querySelector('.album_info, .album-info, .album_count, .pl')) ?? photoCount(item);
                album.photos_count = count ?? album.photos_count ?? this.counts.get(id);
                albums.set(id, album);
            }
            if (!albums.size && (page > 1 || !/(?:没有|暂无|还没|尚无).{0,10}相册|相册\s*[(（]\s*0\s*[)）]/.test(area.textContent))) {
                throw incomplete('无法确认个人相册列表。', {page});
            }
            for (const [id, album] of albums) {
                if (visited.has(id)) throw incomplete('个人相册列表重复。', {page});
                visited.add(id);
                this.observed.add(id);
                this.total = Math.max(this.total, this.observed.size);
                const count = this.counts.get(id);
                if (count != null && album.photos_count != null && album.photos_count !== count) {
                    this.errors.set(id, {page});
                    continue;
                }
                if (this.saved.has(id)) continue;
                const previous = (await this.storage.album.get(id))?.album;
                album.title ||= previous?.title || '相册 ' + id;
                album.description = previous?.description || '';
                album.create_time = previous?.create_time || '';
                await this.saveAlbum(album, id, page);
            }
        }
    }

    async run() {
        const profile = integer(this.targetUser.photo_albums_count);
        this.total = profile ?? 0;
        this.observed = new Set();
        this.saved = new Set();
        this.counts = new Map();
        this.errors = new Map();
        let malformed = false;
        try {
            await this.readList();
        } catch (error) {
            const details = TaskError.diagnostic(error);
            if (details.code !== 'photoIncomplete') throw error;
            this.logger?.event?.('photoListInvalid', details);
            malformed = true;
        }
        if (malformed || !this.saved.size || this.saved.size < this.total) {
            await this.supplement();
        }
        if (this.errors.size || this.completion !== this.total || this.observed.size !== this.total) {
            this.logger?.event?.('photoCountMismatch', {completion: this.completion, total: this.total});
            throw incomplete('本次完成 ' + this.completion + ' / ' + this.total + ' 个相册，未能确认全部照片。请检查后继续。',
                this.errors.values().next().value);
        }
        await this.storage.table('version').put({table: 'photo', version: this.jobId, updated: Date.now()});
    }
}
