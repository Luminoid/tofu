import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {mediaURL} from '../ui/BackupContent.js';
import {checkAPI, checkPage, count as integer, profileNames, verificationURL} from './profilePages.js';

const SITE = 'https://www.douban.com';
const TYPES = ['owned', 'following'];
const CATEGORY = {all: 'owned', owned: 'owned', created: 'owned', collect: 'following',
    following: 'following', follow: 'following'};
const INDEX = {owned: 'all', following: 'collect'};

function incomplete(message, page, reason = 'doulistDirectory', status) {
    const error = new TaskError(message, {code: 'doulistIncomplete', stage: 'parse', page, status});
    error.reason = reason;
    return error;
}

function countMismatch(page, count, total) {
    const error = incomplete('豆列条目数量不符。', page, 'doulistCount');
    // Item counts belong to the list diagnostic, not the task progress
    // (which counts complete lists).
    error.items = {count, total};
    return error;
}

function link(value, base = SITE) {
    if (!value) return null;
    try {
        const url = new URL(value, base);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
        for (const key of [...url.searchParams.keys()]) {
            if (/^(ck|_i|access_token|token|auth|session)$/i.test(key)) url.searchParams.delete(key);
        }
        return url;
    } catch {
        return null;
    }
}

function siteLink(value, base) {
    const target = link(value, base);
    if (!target || !['douban.com', 'www.douban.com', 'm.douban.com'].includes(target.hostname)) return null;
    return target;
}

function listID(value) {
    return integer(siteLink(value)?.pathname.match(/^\/doulist\/(\d+)\/?$/)?.[1]);
}

// A profile has two names, but neither may be substituted for a different
// account. Only the untyped directory can redirect to either category.
function category(url, user) {
    if (url?.origin !== SITE || !user) return null;
    const match = url.pathname.match(/^\/people\/([^/]+)\/doulists(?:\/([^/]+))?\/?$/);
    if (!match || !profileNames(user).has(match[1])) return null;
    if (!match[2]) return 'directory';
    return Object.hasOwn(CATEGORY, match[2]) ? CATEGORY[match[2]] : null;
}

function samePage(url, final, user) {
    if (!final || final.origin !== url.origin || final.username || final.password ||
        integer(final.searchParams.get('start') ?? '0') !== integer(url.searchParams.get('start') ?? '0')) return false;
    if (final.pathname.replace(/\/$/, '') === url.pathname.replace(/\/$/, '')) return true;
    const from = category(url, user);
    const to = category(final, user);
    return !!to && (from === 'directory' || from === to);
}

function text(node) {
    return node?.textContent.trim() || '';
}

// Reuse only the numeric offset. An unrelated pager, skipped range or loop
// cannot turn a truncated scan into a completed list.
function nextOffset(root, url, page, start, size, expected, user) {
    const pager = [...root.querySelectorAll('.paginator')].find(node => !outsideList(node.parentElement) &&
        !node.closest('.doulist-item'));
    const current = pager?.querySelector('.thispage');
    const last = current?.dataset.totalPage;
    if ((text(current) && integer(text(current)) !== page) ||
        (last != null && integer(last) < page)) throw incomplete('豆列页码异常。', page, 'doulistPagination');
    const links = [...pager?.querySelectorAll('a[href]') || []];
    const next = pager?.querySelector('.next a, a.next, a[rel="next"], link[rel="next"]') ||
        [...root.querySelectorAll('a[rel="next"], link[rel="next"]')].find(a => !outsideList(a) && !a.closest('.doulist-item')) ||
        links.find(a => integer(text(a)) === page + 1);
    if (next) {
        const target = siteLink(next.getAttribute('href'), url);
        const offset = integer(target?.searchParams.get('start'));
        const same = user ? category(target, user) === category(url, user) :
            target?.pathname.replace(/\/$/, '') === url.pathname.replace(/\/$/, '');
        if (!target || !same ||
            offset !== start + size || !size) throw incomplete('豆列下一页地址无效。', page, 'doulistPagination');
        return offset;
    }
    if (page < integer(last) || links.some(a => integer(text(a)) > page) || start + size < expected) {
        if (!size) throw incomplete('豆列提前结束。', page, 'doulistPagination');
        return start + size;
    }
    return null;
}

function readItem(node, page) {
    // The row ID identifies membership, while the add button's ID refers to
    // the subject. A subject can appear in many different lists.
    const keys = [node.id.match(/^(?:item[-_]?)?(\d+)$/)?.[1], node.dataset.itemId, node.dataset.doulistItemId]
        .filter(value => value != null && value !== '').map(integer);
    const [id] = keys;
    if (!id || keys.some(key => key !== id)) throw incomplete('豆列条目编号缺失或不一致。', page, 'doulistItemInvalid');
    const info = node.querySelector('.lnk-doulist-add')?.dataset || {};
    const body = node.querySelector('.bd') || node;
    const anchor = body.querySelector('.title a[href], a.title[href]') ||
        body.querySelector('.post a[href], .doulist-subject a[href], .source a[href]');
    const url = link(info.url) || link(anchor?.getAttribute('href'));
    const title = info.title?.trim() || text(body.querySelector('.title')) || text(anchor);
    const image = body.querySelector('.post img, .pic img, .cover img');
    const statusText = text(body.querySelector('.status-text'));
    const images = new Set();
    for (const img of body.querySelectorAll('.status-images a, .status-images img')) {
        const value = img.getAttribute('data-src') || img.getAttribute('src') ||
            img.style.backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
        const src = mediaURL(value);
        if (src) images.add(src);
    }
    const extra = {};
    if (statusText || images.size) extra.status = {text: statusText, images: [...images]};
    const hidden = /^false$/i.test(info.canview) || (!title && !url && !extra.status &&
        /已(?:被(?:作者)?)?删除|不可见|不可访问|无法查看|(?:没有|无)权限查看|已被移除/.test(text(body)));
    if (!title && !url && !extra.status && !hidden) throw incomplete('无法识别豆列条目。', page, 'doulistItemInvalid');
    const item = {
        id: integer(info.id), type: [...body.classList].filter(c => c.startsWith('doulist-')).map(c => c.slice(8)),
        category: integer(info.cate), category_name: info.catename, url: url?.href || '',
        title: title || statusText || (hidden ? '条目暂不可用' : url?.href || '广播'),
        can_view: !hidden && (info.canview == null || /^true$/i.test(info.canview)),
        is_url_subject: /^true$/i.test(info.isurlsubject),
        picture: mediaURL(info.picture || image?.getAttribute('data-src') || image?.getAttribute('src')),
        source: text(node.querySelector('.source')).replace(/^来自[：:]?\s*/, ''),
        abstract: text(body.querySelector('.abstract')) || null,
        comment: text(node.querySelector('.comment-item .comment, .comment-item blockquote, .doulist-comment')) || null,
        extra
    };
    return {id, item, hidden};
}

function update(previous, key, value, version) {
    const result = {...previous, version, [key]: value};
    if (previous && JSON.stringify(previous[key]) !== JSON.stringify(value)) {
        result.history = {...previous.history, [previous.version]: previous[key]};
    }
    return result;
}

function kind(label) {
    if (/(?:收藏|关注|订阅)的?豆列/.test(label)) return 'following';
    if (/(?:创建|建立|发起)的?豆列/.test(label)) return 'owned';
}

function countHint(label) {
    const match = label.match(/[（(]\s*(\d+)\s*[）)]|(\d+)\s*个豆列/);
    return match ? integer(match[1] || match[2]) : null;
}

function collect(group, anchor) {
    const id = listID(anchor.getAttribute('href'));
    if (!id) return;
    const list = group.lists.get(id) || {id};
    list.title ||= text(anchor) || anchor.title;
    group.lists.set(id, list);
    return id;
}

function outsideList(node) {
    return node.closest('aside, .aside, .recommend, .recommendations, .paginator, footer, blockquote, .comments, template');
}

function listCount(body, id, page) {
    // Only the "all" tab counts every membership. The playable filter
    // and category-specific totals can be smaller than the actual list.
    for (const tab of body.querySelectorAll('.doulist-filter a, .doulist-filter .active')) {
        if (outsideList(tab) || tab.closest('.doulist-item')) continue;
        const label = text(tab);
        if (!/^全部\s*[（(]/.test(label)) continue;
        const target = listID(tab.getAttribute('href'));
        if (target && target !== id) throw incomplete('豆列编号与内容页不符。', page, 'doulistConflict');
        const count = countHint(label);
        if (count !== null) return count;
    }
    for (const counter of body.querySelectorAll('.doulist-count, .items-count, .doulist-filter')) {
        if (outsideList(counter) || counter.closest('.doulist-item')) continue;
        const count = integer(text(counter).match(/(\d+)\s*(?:个)?(?:条目|内容)/)?.[1]);
        if (count !== null) return count;
    }
    return null;
}

function listMetadata(body, list) {
    const info = body.querySelector('#doulist-info');
    if (!info) return list;
    const result = {...list};
    const dates = text(info.querySelector('.meta .time'));
    const owner = info.querySelector('.meta a[href*="/people/"]');
    const url = siteLink(owner?.getAttribute('href'));
    if (!list.owner && url && /^\/people\/[\w.-]+\/?$/.test(url.pathname)) {
        result.owner = {name: text(owner), url: SITE + url.pathname};
    }
    const cover = mediaURL(info.querySelector('.doulist-cover img')?.getAttribute('src'));
    const about = info.querySelector('.doulist-about');
    const created = dates.match(/(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*创建/)?.[1];
    const updated = dates.match(/(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*更新/)?.[1];
    if (cover) result.cover_url ||= cover;
    if (about) result.desc ??= text(about);
    if (created) result.create_time ||= created;
    if (updated) result.update_time ||= updated;
    return result;
}

export default class Doulist extends Task {
    get name() {
        return '豆列';
    }

    async request(url, page) {
        try {
            const response = await this.fetch(url.href);
            const {status} = response;
            if ([401, 403, 418, 429].includes(status) || verificationURL(response.url)) {
                throw new TaskError('请在豆瓣确认登录或稍后重试。', {code: 'login', status});
            }
            if (status === 404 || status === 410) throw incomplete('豆列暂不可用。', page, 'doulistUnavailable', status);
            if (status !== 200) throw new TaskError('读取豆列失败。', {code: 'http', status});
            if ((response.redirected || response.url) && !samePage(url, link(response.url), this.targetUser)) {
                checkPage(this.parseHTML(await response.text(), url.href), page);
                throw incomplete('豆列页面跳转到无法确认的地址，已跳过该页。', page, 'doulistRedirect', status);
            }
            return response;
        } catch (error) {
            throw TaskError.annotate(error, {stage: 'fetch', page});
        }
    }

    async document(url, page) {
        const response = await this.request(url, page);
        const final = response.url ? new URL(response.url) : url;
        const doc = this.parseHTML(await response.text(), final.href);
        checkPage(doc, page);
        // The pager can be a sibling of the article. Keep the full content
        // area and exclude sidebars, recommendations and comments explicitly.
        const body = doc.querySelector('#content') || doc.querySelector('main, .article') || doc.body;
        return {body, url: new URL(final.pathname, SITE)};
    }

    async scanAPI(group) {
        const user = integer(this.targetUser.id);
        if (!user) throw incomplete('无法确认用户编号。');
        const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + user + '/' + group.type + '_doulists');
        url.search = new URLSearchParams({count: 50, ck: this.session.cookies.ck, for_mobile: 1});
        let page = 0, start = 0;
        let total;
        do {
            url.searchParams.set('start', start);
            const response = await this.request(url, ++page);
            const raw = await response.text();
            if (raw.trimStart().startsWith('<')) checkPage(this.parseHTML(raw, url.href), page);
            let data;
            try {
                data = JSON.parse(raw);
            } catch {
                throw incomplete('无法解析豆列列表。', page);
            }
            checkAPI(data, page);
            const count = integer(data?.total);
            if (count === null || !Array.isArray(data.doulists) || data.err || data.error ||
                (total !== undefined && count !== total)) throw incomplete('无法确认豆列列表。', page);
            total = count;
            group.expected = Math.max(group.expected, count);
            const before = group.lists.size;
            for (const list of data.doulists) {
                const id = integer(list?.id);
                // A bad entry must not discard other lists on this page.
                // The profile scan below reconciles any rejected IDs.
                if (!id || group.lists.has(id) || (list.url && listID(list.url) !== id)) continue;
                group.lists.set(id, list);
            }
            start += data.doulists.length;
            if (group.lists.size === before && start < total) throw incomplete('豆列列表提前结束。', page);
        } while (start < total);
        if (start !== total || group.lists.size !== total) throw incomplete('豆列数量不符。', page);
    }

    async scanProfile(group) {
        const uid = profileNames(this.targetUser).values().next().value;
        if (!uid) throw incomplete('无法确认个人主页。');
        const path = '/people/' + uid + '/doulists';
        const directory = new URL(path, SITE);
        this.logger?.event?.('doulistFallback', {count: group.lists.size, total: group.expected});
        // A canonical redirect may have supplied the first category page
        // already. Reuse that response only for its own category.
        this.profilePage ??= this.document(directory, 1).catch(error => {
            const {code, status} = TaskError.diagnostic(error);
            if (code === 'doulistIncomplete' && [404, 410].includes(status)) return null;
            throw error;
        });
        const landing = await this.profilePage;
        const route = category(landing?.url, this.targetUser);
        const before = group.lists.size;
        let section;
        let index;
        let found = false;
        if (landing) {
            for (const node of landing.body.querySelectorAll('h1, h2, h3, .hd, a[href]')) {
                if (outsideList(node)) continue;
                const label = text(node);
                if (!node.matches('a')) {
                    if (node.querySelector('a[href*="/doulist/"]') ||
                        node.querySelectorAll('a[href*="/doulists/"]').length > 1) continue;
                    section = kind(label);
                    if (section === group.type) group.expected = Math.max(group.expected, countHint(label) || 0);
                    continue;
                }
                const target = siteLink(node.getAttribute('href'), landing.url);
                if (category(target, this.targetUser) === group.type) {
                    index = new URL(target.pathname, SITE);
                    group.expected = Math.max(group.expected, countHint(label) || 0);
                } else if (route === 'directory' && section === group.type &&
                    !node.closest('nav, .tabs') && collect(group, node)) {
                    found = true;
                }
            }
            // A directory preview is sufficient only if the total is known
            // and accounted for. An unlabeled preview can be truncated.
            if (!index && route === 'directory' && found && group.expected > 0 &&
                group.lists.size === group.expected && group.lists.size > before) {
                group.error = null;
                return;
            }
        }

        // Build the missing route from the verified account and the selected
        // category. Never replay cookies or queries from directory links.
        index ??= new URL(path + '/' + INDEX[group.type], SITE);
        const seen = new Set();
        let start = 0;
        let page = 0;
        do {
            index.searchParams.set('start', start);
            ++page;
            const {body, url} = page === 1 && route === group.type ? landing : await this.document(index, page);
            if (category(url, this.targetUser) !== group.type) throw incomplete('无法确认豆列分类。', page, 'doulistConflict');
            // An HTTP 200 can still be a different tab. Ignore list titles,
            // whose text may happen to describe another category.
            for (const heading of body.ownerDocument.querySelectorAll('#content h1, h2, .tabs .active, .tabs .on')) {
                if (outsideList(heading) || heading.querySelector('a[href*="/doulist/"]') ||
                    heading.querySelectorAll('a[href*="/doulists/"]').length > 1 ||
                    heading.closest('.doulist, .doulist-item')) continue;
                const label = text(heading);
                const type = kind(label);
                if (type && type !== group.type) throw incomplete('豆列分类与网页不符。', page, 'doulistConflict');
                if (type) group.expected = Math.max(group.expected, countHint(label) || 0);
            }
            const ids = new Set();
            for (const anchor of body.querySelectorAll('a[href*="/doulist/"]')) {
                if (outsideList(anchor) || anchor.closest('nav, .tabs')) continue;
                const id = collect(group, anchor);
                if (!id || ids.has(id)) continue;
                if (seen.has(id)) throw incomplete('豆列网页重复。', page, 'doulistPagination');
                ids.add(id);
                seen.add(id);
            }
            if (!ids.size && (page > 1 || group.lists.size || group.expected ||
                !/(没有|暂无|还没|尚未).{0,12}豆列/.test(text(body)))) {
                throw incomplete('无法确认豆列网页。', page);
            }
            start = nextOffset(body, url, page, start, ids.size, undefined, this.targetUser);
        } while (start !== null);
        if (seen.size < group.expected || seen.size !== group.lists.size) {
            throw incomplete('豆列数量与列表不符。', page);
        }
        group.error = null;
    }

    async readList(id, list, type, ordinal) {
        const url = new URL('/doulist/' + id + '/', SITE);
        let expected = integer(list.items_count);
        if (list.items_count != null && expected === null) throw incomplete('无法识别豆列条目总数。', 1, 'doulistCount');
        const entries = new Map();
        let unavailable = 0;
        let start = 0;
        let page = 0;
        let title = list.title;
        do {
            url.searchParams.set('start', start);
            const {body} = await this.document(url, ++page);
            if (page === 1) {
                title ||= text(body.ownerDocument.querySelector('#content h1, h1'));
                list = listMetadata(body, list);
            }
            const count = listCount(body, id, page);
            if (count !== null) {
                if (expected !== null && expected !== count) throw countMismatch(page, count, expected);
                expected = count;
            }
            const nodes = [...body.querySelectorAll('.doulist-item')].filter(node =>
                !outsideList(node) && !node.parentElement.closest('.doulist-item') && !node.matches('.ad, .advertisement, [data-ad]'));
            const blank = !nodes.length && (/(?:暂无|没有|还没).{0,12}(?:条目|内容)/.test(text(body)) ||
                (expected === 0 && (count === 0 || body.querySelector('.doulist-items, #doulist, .doulist-list'))));
            if (!nodes.length && (page > 1 || !blank)) {
                throw incomplete('无法确认豆列内容。', page, 'doulistMarkup');
            }
            for (const node of nodes) {
                const entry = readItem(node, page);
                if (entries.has(entry.id)) throw incomplete('豆列条目编号重复。', page, 'doulistPagination');
                entries.set(entry.id, entry);
                if (entry.hidden) unavailable++;
            }
            if (expected !== null && entries.size > expected) throw countMismatch(page, entries.size, expected);
            this.logger?.event?.('doulistPage', {list: ordinal, page, count: entries.size, total: expected});
            start = nextOffset(body, url, page, start, nodes.length, expected);
        } while (start !== null);
        if (!title) throw incomplete('无法确认豆列标题。', page, 'doulistMarkup');
        if (expected !== null && entries.size !== expected) throw countMismatch(page, entries.size, expected);
        const db = this.storage;
        const version = this.jobId;
        // A failed page must leave the last complete list and its entries intact.
        await db.transaction('rw', db.doulist, db.doulistItem, async () => {
            const previous = await db.doulist.get(id);
            const old = previous?.doulist;
            if (expected === null && integer(old?.items_count) > entries.size) {
                throw countMismatch(page, entries.size, integer(old.items_count));
            }
            const owner = list.owner ?? old?.owner ?? (type === 'owned' ?
                {id: this.targetUser.id, name: this.targetUser.name, url: this.targetUser.url} : {});
            const details = {...old, ...list, title, url: url.origin + url.pathname, items_count: entries.size,
                owner: {...owner, name: owner.name || '', url: siteLink(owner.url)?.href || ''},
                cover_url: mediaURL(list.cover_url ?? old?.cover_url)};
            const ids = [...entries.keys()];
            for (let i = 0; i < ids.length; i += 256) {
                const batch = ids.slice(i, i + 256);
                const saved = await db.doulistItem.where(':id').anyOf(batch).toArray();
                const prior = new Map(saved.map(row => [row.id, row]));
                const rows = batch.map(key => {
                    const {item, hidden} = entries.get(key);
                    const before = prior.get(key);
                    if (before && before.doulist !== id) throw incomplete('条目与其他豆列编号冲突。', page, 'doulistConflict');
                    const value = hidden && before ? {...before.item, can_view: false} : item;
                    if (before && !hidden && !item.id) {
                        // The web version can omit the add button, comments
                        // or previews while still returning the membership.
                        if (value.title === value.url && before.item.title) value.title = before.item.title;
                        for (const field of ['id', 'category', 'category_name', 'source', 'url',
                            'picture', 'comment', 'abstract']) {
                            if (!value[field] && before.item[field]) value[field] = before.item[field];
                        }
                        if (!value.extra.status && before.item.extra?.status) value.extra.status = before.item.extra.status;
                    }
                    return {...update(before, 'item', value, version), id: key, doulist: id};
                });
                await db.doulistItem.bulkPut(rows);
            }
            await db.doulist.put({...update(previous, 'doulist', details, version), id, type});
        });
        return {count: entries.size, page, unavailable};
    }

    async run() {
        this.total = this.completion = 0;
        this.profilePage = null;
        const groups = TYPES.map(type => {
            const profile = integer(this.targetUser[type + '_doulist_count']);
            return {type, profile, expected: profile ?? 0, lists: new Map()};
        });
        const recover = async (action, group, {api = false, list} = {}) => {
            try {
                await action();
            } catch (error) {
                const details = TaskError.diagnostic(error);
                if (details.code !== 'doulistIncomplete') throw TaskError.annotate(error, {list});
                // A directory error can be replaced by a successful profile
                // scan. Log each final gap with ordinals, never IDs or URLs.
                if (!api) {
                    this.logger?.event?.(error.reason, {list, page: details.page,
                        status: details.status, ...error.items});
                }
                if (!group.error || !list) group.error = error;
            }
        };
        for (const group of groups) await recover(() => this.scanAPI(group), group, {api: true});
        for (const group of groups) {
            if (group.error || group.lists.size < group.expected || (!group.lists.size && group.profile === null)) {
                await recover(() => this.scanProfile(group), group);
            }
            this.logger?.event?.(group.type === 'owned' ? 'doulistOwned' : 'doulistFollowing',
                {count: group.lists.size, total: group.expected});
        }
        this.profilePage = null;

        this.total = groups.reduce((sum, group) => sum + Math.max(group.expected, group.lists.size), 0);
        let ordinal = 0, stored = 0, unavailable = 0;
        for (const group of groups) {
            for (const [id, list] of group.lists) {
                ordinal++;
                await recover(async () => {
                    if (groups.some(other => other !== group && other.lists.has(id))) {
                        throw incomplete('创建和收藏的豆列编号重复。', 1, 'doulistConflict');
                    }
                    const saved = await this.readList(id, list, group.type, ordinal);
                    this.step();
                    stored += saved.count;
                    unavailable += saved.unavailable;
                    this.logger?.event?.('doulistSaved', {list: ordinal, ...saved});
                }, group, {list: ordinal});
            }
        }
        this.logger?.event?.('doulistSummary', {completion: this.completion, total: this.total, discovered: ordinal,
            stored, unavailable, skipped: this.total - this.completion});
        const failed = groups.find(group => group.error);
        if (failed) throw failed.error;
        if (this.completion !== this.total) throw incomplete('豆列数量不符，请核对备份后重试。');
        await this.storage.table('version').put({table: 'doulist', version: this.jobId, updated: Date.now()});
    }
}
