'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {profilePath, readStatusPage, statusID, statusTime} from './statusPage.js';
import {checkAPI, checkPage, directStatusDenial, profileNames, statusDetailChallenge} from './profilePages.js';
import {mediaURL} from '../ui/BackupContent.js';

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
    return !!(status.text.trim() || status.activity || status.images?.length || status.card || status.topic ||
        status.parent_status || status.reshared_status);
}

// Reposts and image-only entries may omit the caption entirely.
function normalizePost(status, depth = 0) {
    if (unavailable(status) || depth > 20) return status;
    const normalized = {...status, text: status.text ?? '', create_time: statusTime(status.create_time)};
    if (Array.isArray(status.images)) {
        normalized.images = status.images.map(image => {
            const normal = mediaURL(image?.normal?.url || image?.medium?.url || image?.small?.url);
            const large = mediaURL(image?.raw?.url) || mediaURL(image?.original?.url) ||
                mediaURL(image?.large?.url) || mediaURL(image?.url);
            if (!normal && !large) return null;
            return {...image, normal: {...image.normal, url: normal || large}, large: {...image.large, url: large || normal}};
        });
    }
    for (const key of ['parent_status', 'reshared_status']) {
        if (status[key]) normalized[key] = normalizePost(status[key], depth + 1);
    }
    return normalized;
}

function containsPhoto(post) {
    return !!post && (!!post.images?.length || containsPhoto(post.reshared_status) || containsPhoto(post.parent_status));
}

// Earlier desktop scans mixed recommendation thumbnails into the gallery.
// Only discard that exact preview shape when a fresh scan supersedes it.
function previewOnly(image) {
    const urls = [image?.normal?.url, image?.large?.url].filter(Boolean);
    return urls.length && urls.every(url => /^https?:\/\/[^/]+\/view\/status\/small\//.test(url));
}

// The API carries richer detail, but a later preview can fill gaps. A photo
// recovered from another source/version must never acquire upload permission.
function mergePost(row, previous) {
    if (previous?.mergeHistory) row = {...row, mergeHistory: previous.mergeHistory};
    if (!readable(previous?.status)) return row;
    const preferPrevious = row.fromWeb && !previous.fromWeb;
    const primary = preferPrevious ? previous : row;
    const secondary = preferPrevious ? row.status : previous.status;
    const merged = {...primary};
    function fill(base, fallback) {
        const status = {...base};
        if (!statusTime(status.create_time)) status.create_time = statusTime(fallback.create_time);
        for (const key of ['card', 'topic', 'sharing_url']) {
            if (!status[key] && fallback[key]) status[key] = fallback[key];
        }
        const retained = previous.fromWeb && !preferPrevious && !previous.webChecked
            ? fallback.images?.filter(image => !previewOnly(image)) : fallback.images;
        if (retained?.length > (status.images?.length ?? 0)) {
            status.images = retained;
            delete merged.version;
        } else if (retained?.length && status.images?.length) {
            // A page can still show every thumbnail after dropping the
            // original links. Match by URL, never by gallery position.
            const originals = new Map(retained.map(image => [mediaURL(image.normal.url), mediaURL(image.large.url)]));
            status.images = status.images.map(image => {
                const normal = mediaURL(image.normal.url);
                const original = normal && originals.get(normal);
                if (!original || original === normal || mediaURL(image.large.url) !== normal) return image;
                delete merged.version;
                return {...image, large: {...image.large, url: original}};
            });
        }
        for (const key of ['reshared_status', 'parent_status']) {
            if (!fallback[key]) continue;
            if (!status[key]) {
                status[key] = fallback[key];
                delete merged.version;
            } else if (statusID(status[key].id) && statusID(status[key].id) === statusID(fallback[key].id)) {
                status[key] = fill(status[key], fallback[key]);
            }
        }
        return status;
    }
    merged.status = fill(primary.status, secondary);
    return merged;
}

function checkResponse(response, page) {
    if ([401, 403, 418, 429].includes(response.status)) {
        throw new TaskError('请在豆瓣确认账号，稍后再试。', {code: 'login', stage: 'fetch', page, status: response.status});
    }
    if (!response.ok) {
        throw new TaskError('广播请求失败，请稍后再试。', {code: 'http', stage: 'fetch', page, status: response.status});
    }
}

export default class Status extends Task {
    allowSingleGap = true;

    get name() {
        return '广播';
    }

    report(code, extra = {}) {
        this.logger?.event?.(code, {page: this.page, completion: this.completion, total: this.total, ...extra});
    }

    async request(url, detail = false) {
        try {
            const response = await this.fetch(url.href);
            if (detail && directStatusDenial(url, response) && !statusDetailChallenge(await response.text())) {
                this.detailDeferred = true;
                this.report('statusDetailDeferred', {status: response.status});
                return null;
            }
            checkResponse(response, this.page);
            return response;
        } catch (error) {
            throw TaskError.annotate(error, {page: this.page, stage: 'fetch'});
        }
    }

    async api(path, query = {}, detail = false) {
        if (detail && this.detailDeferred) return null;
        const url = new URL(path, API);
        url.search = new URLSearchParams({...query, ck: this.session.cookies.ck, for_mobile: 1});
        let response;
        try {
            response = await this.request(url, detail);
            if (!response) return null;
        } catch (error) {
            if (detail && [404, 410].includes(TaskError.diagnostic(error).status)) return null;
            throw error;
        }
        const raw = await response.text();
        let json;
        try {
            json = JSON.parse(raw);
        } catch {
            if (raw.trimStart().startsWith('<')) checkPage(this.parseHTML(raw, url.href), this.page);
            return null;
        }
        checkAPI(json, this.page);
        if (json?.err || json?.error || (json?.code && !json?.items && !json?.id && !json?.status)) {
            if (detail) return null;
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
                const detail = await this.api(String(id), {}, true);
                const full = detail?.status || detail;
                status = statusID(full?.id) === id && (!full.author || this.matchesAuthor(full.author)) &&
                    typeof full.text === 'string' && full.text.trim() &&
                    !truncated(full.text) ? {...status, ...full} : null;
            }
            status = normalizePost(status);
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

    async savePage(rows, issues = new Map()) {
        if (!rows.length) return 0;
        const db = this.storage;
        const pending = new Map();
        for (const row of rows) {
            if (!this.saved.has(row.id) || this.unresolved.has(row.id)) pending.set(row.id, row);
        }
        if (!pending.size) return 0;
        try {
            await db.transaction('rw', db.status, async () => {
                for (const [id, row] of pending) {
                    const merged = mergePost(row, await db.status.get(id));
                    pending.set(id, merged);
                    await db.status.put(merged);
                }
            });
        } catch (error) {
            throw TaskError.annotate(error, {page: this.page, stage: 'save'});
        }
        // Count unique rows only after the entire transaction commits.
        const before = this.saved.size;
        for (const [id, row] of pending) {
            this.saved.add(id);
            const issue = issues.get(id);
            const quote = row.status.reshared_status || row.status.parent_status;
            if (quote) this.reposts.add(id);
            if (containsPhoto(row.status)) this.illustrated.add(id);
            const gallery = issue?.quote ? quote : row.status;
            if (!statusTime(row.status.create_time) || (issue?.quote && !quote) ||
                (issue?.images && (gallery?.images?.length || 0) < issue.minimumImages)) this.unresolved.add(id);
            else this.unresolved.delete(id);
        }
        this.completion = this.saved.size;
        return this.completion - before;
    }

    matchesAuthor(author) {
        if (!author) return false;
        return author.id != null ? String(author.id) === String(this.targetUser.id) :
            profileNames(this.targetUser).has(String(author.uid));
    }

    // A single-post lookup must match both the outer ID and the selected
    // account. Keep the result local even if the API marks it public.
    async readDetail(id) {
        const response = await this.api(String(id), {}, true);
        const post = response?.status || response;
        if (statusID(post?.id) !== id || !this.matchesAuthor(post.author)) return null;
        const status = normalizePost(post);
        if (!readable(status) || truncated(status.text)) return null;
        return {id, status, created: Date.now(), fromWeb: true, webChecked: true};
    }

    async repairPage(batch) {
        const rows = new Map(batch.rows.map(row => [row.id, row]));
        const required = new Set(batch.repair);
        const candidates = new Set(required);
        // The old parser left no indication that a text-only row had an
        // attachment. Check those ambiguous legacy rows once. Avoid issuing
        // a detail request per card or repeating an unavailable endpoint.
        const ambiguous = batch.rows.filter(({id, status}) => !this.saved.has(id) && !status.card &&
            !status.images?.length && !status.reshared_status && !status.parent_status);
        for (const row of rows.values()) row.webChecked = true;
        if (ambiguous.length) {
            const earlier = await this.storage.status.where(':id').anyOf(ambiguous.map(row => row.id)).toArray();
            for (const prior of earlier) {
                if (!prior.fromWeb || prior.webChecked || containsPhoto(prior.status)) continue;
                // Only a successful detail lookup can resolve an ambiguous
                // legacy row. Keep skipped or unavailable ones retryable.
                delete rows.get(prior.id).webChecked;
                candidates.add(prior.id);
            }
        }
        let checked = 0, restored = 0;
        for (const id of candidates) {
            if ((this.saved.has(id) && !this.unresolved.has(id)) || this.processedDetails.has(id)) continue;
            if (!required.has(id) && this.detailMisses >= 3) continue;
            this.processedDetails.add(id);
            // Keep a known missing post in the gap count even when an
            // earlier refusal already stopped detail requests for this run.
            if (required.has(id) && !rows.has(id)) this.unresolved.add(id);
            if (this.detailDeferred) continue;
            checked++;
            const detail = await this.readDetail(id);
            if (detail) {
                this.detailMisses = 0;
                rows.set(id, mergePost(detail, rows.get(id)));
                restored++;
            } else {
                this.detailMisses++;
            }
        }
        if (checked) this.report('statusDetailCheck', {count: restored, discovered: checked});
        return [...rows.values()];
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
            const count = await this.savePage(batch.rows);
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
        this.detailMisses = 0;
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
            checkPage(doc, this.page);
            const batch = readStatusPage(doc, this.targetUser, this.page);
            if (batch.unrecoverable) {
                this.report('statusFormat');
                invalid = true;
            }
            const rows = await this.repairPage(batch);
            if (!rows.length && !batch.repair.length) return false;
            // Page one commonly overlaps the entire API result. Compare
            // against earlier desktop pages, not the combined set.
            const before = seen.size;
            for (const row of rows) seen.add(row.id);
            for (const id of batch.repair) seen.add(id);
            if (seen.size === before) {
                this.report('statusRepeated');
                return false;
            }
            const count = await this.savePage(rows, batch.issues);
            const missing = batch.repair.filter(id => this.unresolved.has(id)).length;
            if (missing) this.report('statusDetailGap', {count: missing});
            this.report('statusWebPage', {count, duplicates: rows.length - count});
            if (!batch.following) return !invalid;
        }
    }

    async run() {
        this.total = statusID(this.targetUser.statuses_count) || 0;
        this.page = this.completion = 0;
        this.skipped = 0;
        this.detailDeferred = false;
        this.processedDetails = new Set();
        this.saved = new Set();
        this.unresolved = new Set();
        this.reposts = new Set();
        this.illustrated = new Set();
        const finished = (await this.scanAPI() && !this.unresolved.size) || await this.scanDesktop();
        this.stored = await this.storage.status.count();
        this.report('statusWebSummary', {reposts: this.reposts.size, illustrated: this.illustrated.size,
            skipped: this.unresolved.size});
        // Only one identified post may be incomplete after a verified end.
        // A missing field on a saved row cannot also explain a missing row.
        // Leave the last full version pending so no partial data is uploaded.
        if (finished && this.allowSingleGap && this.unresolved.size === 1) {
            const [id] = this.unresolved;
            const covered = this.completion + (this.saved.has(id) ? 0 : 1);
            if (this.processedDetails.has(id) && covered > 1 && covered >= this.total) {
                this.skipped = 1;
                this.report('statusPartial', {skipped: this.skipped, stored: this.stored});
                return;
            }
        }
        if (!finished || this.unresolved.size || this.completion < this.total) {
            const expected = this.total ? '，主页显示 ' + this.total + ' 条' : '';
            const gaps = this.unresolved.size ? '，' + this.unresolved.size + ' 条缺少时间、正文、原文或配图' : '';
            throw new TaskError('本次保存 ' + this.completion + ' 条' + expected + gaps + '。未能确认已读完，请检查后继续。',
                {stage: 'parse', code: 'statusIncomplete', page: this.page});
        }
        await this.storage.table('version').put({table: 'status', version: this.jobId, updated: Date.now()});
    }
}
