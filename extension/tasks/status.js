'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {profilePath, readStatusPage, statusID} from './statusPage.js';

const API = 'https://m.douban.com/rexxar/api/v2/status/';
const WEB = 'https://www.douban.com';

function truncated(text) {
    return typeof text === 'string' && text.length >= 140 && text.endsWith('...');
}

function unavailable(status) {
    return !status || status.hidden || status.deleted || status.is_hidden || status.is_deleted;
}

// The browser and spreadsheet both follow embedded posts. A valid ID by
// itself does not make a post (or its embedded author and photos) readable.
function readable(status, depth = 0) {
    if (unavailable(status) || depth > 20 ||
        typeof status.author?.name !== 'string' || typeof status.text !== 'string') return false;
    if (status.images != null && (!Array.isArray(status.images) || status.images.some(image =>
        typeof image?.normal?.url !== 'string' || typeof image?.large?.url !== 'string'))) return false;
    if (status.card?.image && typeof status.card.image.normal?.url !== 'string') return false;
    if (status.parent_status && !readable(status.parent_status, depth + 1)) return false;
    if (status.reshared_status && !readable(status.reshared_status, depth + 1)) return false;
    return !!(status.text.trim() || status.activity || status.images?.length || status.card ||
        status.parent_status || status.reshared_status);
}

function checkResponse(response, page) {
    if ([401, 403, 429].includes(response.status)) {
        throw new TaskError('请在豆瓣确认账号，稍后再试。', {code: 'login', stage: 'fetch', page, status: response.status});
    }
    if (!response.ok) {
        throw new TaskError('广播请求失败，请稍后再试。', {code: 'http', stage: 'fetch', page, status: response.status});
    }
}

export default class Status extends Task {
    get name() {
        return '广播';
    }

    report(code, extra = {}) {
        this.logger?.event?.(code, {page: this.page, completion: this.completion, total: this.total, ...extra});
    }

    async request(url) {
        try {
            const response = await this.fetch(url.href);
            checkResponse(response, this.page);
            return response;
        } catch (error) {
            throw TaskError.annotate(error, {page: this.page, stage: 'fetch'});
        }
    }

    async api(path, query = {}) {
        const url = new URL(path, API);
        url.search = new URLSearchParams({...query, ck: this.session.cookies.ck, for_mobile: 1});
        const response = await this.request(url);
        const json = await response.json().catch(() => null);
        if (json?.err || json?.error || (json?.code && !json?.items && !json?.id && !json?.status)) {
            throw new TaskError('豆瓣未返回广播，请确认登录和访问权限后再试。',
                {code: 'response', stage: 'parse', page: this.page, status: response.status});
        }
        return json;
    }

    async apiRows(items) {
        const rows = [];
        let invalid = false;
        let duplicates = 0;
        const found = new Set();
        for (const item of items) {
            let status = item?.status;
            const id = statusID(status?.id);
            if (!id) {
                invalid = true;
                continue;
            }
            if (found.has(id) || this.saved.has(id)) {
                duplicates++;
                continue;
            }
            if (!unavailable(status) && truncated(status.text)) {
                const detail = await this.api(String(id));
                const full = detail?.status || detail;
                status = statusID(full?.id) === id && typeof full.text === 'string' && full.text.trim() &&
                    !truncated(full.text) ? {...status, ...full} : null;
            }
            if (!readable(status)) {
                this.unresolved.add(id);
                invalid = true;
                continue;
            }
            found.add(id);
            rows.push({...item, id, created: Date.now(), status, version: this.jobId});
        }
        return {rows, invalid, duplicates};
    }

    async savePage(rows, web) {
        if (!rows.length) return 0;
        const db = this.storage;
        const pending = new Map();
        for (const row of rows) {
            if (!this.saved.has(row.id)) pending.set(row.id, row);
        }
        if (!pending.size) return 0;
        try {
            await db.transaction('rw', db.status, async () => {
                for (const row of pending.values()) {
                    // A desktop summary never replaces a richer API record.
                    if (web) {
                        const old = await db.status.get(row.id);
                        if (old && !old.fromWeb && readable(old.status)) continue;
                    }
                    await db.status.put(row);
                }
            });
        } catch (error) {
            throw TaskError.annotate(error, {page: this.page, stage: 'save'});
        }
        // Count unique rows only after the entire transaction commits.
        for (const id of pending.keys()) {
            this.saved.add(id);
            this.unresolved.delete(id);
        }
        this.completion = this.saved.size;
        return pending.size;
    }

    async scanAPI() {
        const cursors = new Set();
        let cursor = '';
        let alternate;
        let invalid = false;
        while (true) {
            this.page++;
            const json = await this.api('user_timeline/' + this.targetUser.id, {max_id: cursor});
            if (!Array.isArray(json?.items)) {
                this.report('statusFormat');
                return false;
            }
            const more = [true, 1, '1', 'true'].includes(json.has_more);
            const end = [false, 0, '0', 'false'].includes(json.has_more);
            if (!json.items.length && !more && this.completion >= this.total) return !invalid;
            const batch = await this.apiRows(json.items);
            if (batch.invalid) {
                this.report('statusFormat');
                invalid = true;
            }
            const count = await this.savePage(batch.rows, false);
            if (json.items.length) this.report('statusPage', {count, duplicates: batch.duplicates});
            if (end && this.completion >= this.total) return !invalid;
            if (!count) {
                if (json.items.length) this.report('statusRepeated');
                // A stale next_max_id can return an empty or identical page.
                // Retry once from the preceding page's last actual post.
                if (!alternate) return false;
                cursors.add(alternate);
                cursor = String(alternate);
                alternate = undefined;
                continue;
            }
            // A false end flag can appear on the first page. Probe the next
            // cursor while the profile still reports more than we collected.
            const tail = json.items.findLast(item => statusID(item?.status?.id));
            const candidates = new Set([json.next_max_id, tail?.status.id].map(statusID).filter(id => id && !cursors.has(id)));
            const [next, fallback] = candidates;
            if (!next) {
                this.report('statusRepeated');
                return false;
            }
            alternate = fallback;
            cursors.add(next);
            cursor = String(next);
        }
    }

    async scanDesktop() {
        this.report('statusFallback');
        const path = profilePath(this.targetUser);
        const seen = new Set();
        let invalid = false;
        this.page = 0;
        while (true) {
            this.page++;
            const url = new URL(path, WEB);
            url.searchParams.set('p', this.page);
            const response = await this.request(url);
            if (response.url) {
                const final = new URL(response.url);
                const name = final.pathname.match(/^\/people\/([^/]+)\/statuses\/?$/)?.[1];
                if (final.origin !== WEB || !name || ![String(this.targetUser.id), this.targetUser.uid].includes(name)) {
                    throw new TaskError('广播网页发生跳转，请在豆瓣确认登录后重试。', {stage: 'fetch', code: 'login', page: this.page});
                }
            }
            const doc = this.parseHTML(await response.text(), url.href);
            const batch = readStatusPage(doc, this.targetUser, this.page);
            if (batch.invalid) {
                this.report('statusFormat');
                invalid = true;
            }
            if (!batch.rows.length) return false;
            // Page one commonly overlaps the entire API result. Compare
            // against earlier desktop pages, not the combined set.
            const before = seen.size;
            for (const row of batch.rows) seen.add(row.id);
            if (seen.size === before) {
                this.report('statusRepeated');
                return false;
            }
            const count = await this.savePage(batch.rows, true);
            this.report('statusWebPage', {count, duplicates: batch.rows.length - count});
            if (!batch.following) return !invalid;
        }
    }

    async run() {
        this.total = statusID(this.targetUser.statuses_count) || 0;
        this.page = this.completion = 0;
        this.saved = new Set();
        this.unresolved = new Set();
        const finished = await this.scanAPI() || await this.scanDesktop();
        this.stored = await this.storage.status.count();
        if (!finished || this.unresolved.size || this.completion < this.total) {
            const expected = this.total ? '，主页显示 ' + this.total + ' 条' : '';
            throw new TaskError('本次保存 ' + this.completion + ' 条' + expected + '。未能确认已读完，请检查后继续。',
                {stage: 'parse', code: 'statusIncomplete', page: this.page});
        }
        await this.storage.table('version').put({table: 'status', version: this.jobId, updated: Date.now()});
    }
}
