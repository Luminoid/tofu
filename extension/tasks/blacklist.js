'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';

const LIST = 'https://www.douban.com/contacts/blacklist';
const PAGE_SIZE = 72; // Legacy pages may provide a page count without a next link.

function doubanURL(value) {
    if (!value) return null;
    try {
        const url = new URL(value, LIST);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
        if (!/(^|\.)douban(io)?\.com$/.test(url.hostname)) return null;
        url.protocol = 'https:';
        url.search = '';
        url.hash = '';
        return url;
    } catch {
        return null;
    }
}

function readUser(row) {
    // Read raw attributes against our known origin. A page's <base> and
    // tracking parameters must not become part of an exported profile URL.
    const image = row.querySelector('img.imgg, img.face') || row.querySelector('img');
    const avatar = doubanURL(image?.getAttribute('data-src') || image?.getAttribute('src'));
    const imageID = avatar?.pathname.match(/\/icon\/u(\d+)(?:-\d+)?\.\w+$/)?.[1];
    let uid, name;
    for (const anchor of row.querySelectorAll('a[href]')) {
        const link = doubanURL(anchor.getAttribute('href'));
        if (!link || !['www.douban.com', 'douban.com', 'm.douban.com'].includes(link.hostname)) continue;
        const profile = link.pathname.match(/^\/people\/([\w.-]+)\/?$/)?.[1];
        if (!profile || (uid && profile !== uid)) continue;
        uid = profile;
        name ||= anchor.textContent.trim();
    }
    const rowID = row.dataset.userId || row.id.match(/^u(\d+)$/)?.[1] || row.querySelector('[data-user-id]')?.dataset.userId;
    const numeric = /^\d+$/.test(rowID) ? rowID : imageID;
    uid ||= row.dataset.uid || row.querySelector('[data-uid]')?.dataset.uid || numeric;
    if (!uid || !/^[\w.-]+$/.test(uid) || uid === '.' || uid === '..') return null;
    // The profile's public handle suffices when there is no numeric ID.
    // Do not make a second authenticated request just to resolve a portrait.
    const id = /^\d+$/.test(uid) ? uid : numeric || null;
    return {
        uid, id, name: name || image?.alt.trim() || uid,
        avatar: avatar?.href || null,
        uri: 'douban://douban.com/user/' + (id || uid),
        url: 'https://www.douban.com/people/' + uid + '/'
    };
}

function pageError(page, reason) {
    return new TaskError('第 ' + page + ' 页' + reason + '。本次未更新黑名单。', {stage: 'parse', page, code: 'parse'});
}

// Trust only the offset, never forward a URL or its other parameters.
function listOffset(href) {
    if (!href) return null;
    try {
        const target = new URL(href, LIST);
        if (target.origin + target.pathname.replace(/\/$/, '') !== LIST || target.username || target.password) return null;
        const offset = target.searchParams.get('start') ?? '0';
        return /^\d+$/.test(offset) && Number.isSafeInteger(Number(offset)) ? Number(offset) : null;
    } catch {
        return null;
    }
}

function readPage(doc, page, start, knownTotal) {
    if (doc.querySelector('form input[type="password"], #captcha_image, #captcha_solution')) {
        throw new TaskError('请在豆瓣确认登录或完成验证后重试。', {stage: 'parse', page, code: 'login'});
    }
    const list = doc.querySelector('.obss.namel, #content .article .obss, #content .article .user-list') || doc.querySelector('#blacklist');
    const rows = [];
    for (const child of list?.children || []) {
        if (child.matches('dl, li, .obu')) {
            rows.push(child);
        } else if (child.matches('a, [data-uid], [data-user-id]')
            || child.querySelector('dl, li, .obu, a[href*="/people/"], [data-uid], [data-user-id]')) {
            throw pageError(page, '的用户列表格式发生变化');
        }
    }
    const paginator = doc.querySelector('.paginator');
    const rawTotal = paginator?.querySelector('.thispage')?.dataset.totalPage;
    const total = rawTotal === undefined ? knownTotal : Number(rawTotal);
    if (!Number.isSafeInteger(total) || total < page || total < knownTotal) {
        throw pageError(page, '的页码无效');
    }

    const next = paginator?.querySelector('.next a, a.next, a[rel="next"]') || doc.querySelector('a[rel="next"]');
    let nextStart;
    if (next) {
        nextStart = listOffset(next.getAttribute('href'));
        if (nextStart === null || nextStart <= start) throw pageError(page, '的下一页链接无效');
    } else if (page < total) {
        nextStart = start + PAGE_SIZE;
    }

    if (!rows.length) {
        // A login page, challenge, changed layout or blank later page must
        // never be mistaken for a successful, empty replacement snapshot.
        const content = doc.querySelector('#content .article') || doc.querySelector('#content') || list;
        const text = content?.textContent.replace(/\s+/g, '') || '';
        const empty = /黑名单(?:中|里|内)?(?:暂时|目前|现在)?还?(?:是空的|为空|没有(?:人|任何|用户|成员)|暂无)|(?:还没|尚未|没有|暂无).{0,12}(?:加入到?|在)黑名单/.test(text);
        if (page !== 1 || nextStart || !empty || content?.querySelector('dl, .obu, a[href*="/people/"]')) {
            throw pageError(page, '无法确认列表内容');
        }
    }
    return {rows, nextStart, total: Math.max(total, nextStart ? page + 1 : page)};
}

export default class Blacklist extends Task {
    async run() {
        if (this.isOtherUser) throw new TaskError('不能备份其他用户的黑名单');
        const users = new Map();
        let page = 0;
        let start = 0;
        this.total = 1;
        do {
            page++;
            let body;
            try {
                const response = await this.fetch(LIST + '?start=' + start);
                if (response.status !== 200) {
                    throw new TaskError('第 ' + page + ' 页读取失败（HTTP ' + response.status + '）。', {code: 'http', status: response.status});
                }
                if (response.redirected && listOffset(response.url) !== start) {
                    throw new TaskError('页面已跳转，请确认登录后重试。', {code: 'response'});
                }
                body = await response.text();
            } catch (error) {
                throw TaskError.annotate(error, {stage: 'fetch', page});
            }
            try {
                const doc = this.parseHTML(body, LIST);
                const result = readPage(doc, page, start, this.total);
                this.total = result.total;
                for (const row of result.rows) {
                    const user = readUser(row);
                    if (!user) throw pageError(page, '有无法识别的用户');
                    if (users.has(user.uid)) throw pageError(page, '出现重复用户');
                    users.set(user.uid, user);
                }
                start = result.nextStart;
                this.step();
            } catch (error) {
                throw TaskError.annotate(error, {stage: 'parse', page});
            }
        } while (start !== undefined);

        // Publish the rows and their version together. The explorer and Excel
        // exporter continue to see the previous snapshot on any failure.
        const version = this.jobId;
        try {
            const blacklist = this.storage.blacklist;
            const versions = this.storage.table('version');
            await this.storage.transaction('rw', blacklist, versions, async () => {
                if (users.size) await blacklist.bulkAdd(Array.from(users.values(), user => ({version, user})));
                await versions.put({table: 'blacklist', version, updated: Date.now()});
            });
        } catch (error) {
            throw TaskError.annotate(error, {stage: 'save', page});
        }
        this.complete();
    }

    get name() {
        return '黑名单';
    }
}
