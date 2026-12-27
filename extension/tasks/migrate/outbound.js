import Task from '../../services/Task.js';
import TaskError from '../../services/TaskError.js';
import Draft from '../../vendor/draft.js';

export function isPublic(record, publicAlbum = false) {
    if (!record || record.deleted || record.is_deleted || record.hidden || record.is_hidden || record.removedBySource) return false;
    // Require positive evidence and reject contradictory or unfamiliar flags.
    // Individual photos without their own flag inherit the album's visibility.
    const flags = {is_private: false, is_public: true, privacy: 'public', visibility: 'public'};
    let known = publicAlbum;
    for (const [key, value] of Object.entries(flags)) {
        if (!Object.hasOwn(record, key)) continue;
        if (record[key] !== value) return false;
        known = true;
    }
    return known;
}

export function validID(id) {
    return ['string', 'number'].includes(typeof id) && /^\d+$/.test(id) &&
        Number.isSafeInteger(Number(id)) && Number(id) > 0;
}

async function currentSnapshot(storage, table) {
    const snapshot = await storage.table('version').get(table);
    const version = snapshot?.version;
    return !snapshot?.pending && Number.isSafeInteger(version) && version > 0 ? snapshot : null;
}

export async function outboundFilter(storage, table) {
    const snapshot = await currentSnapshot(storage, table);
    return row => {
        if (!snapshot) return false;
        const {version, verifiedMergeVersion} = snapshot;
        // Older merge builds kept a current-looking version on disputed
        // rows. Only a completed scan under the new rules can confirm them.
        if (row.mergeHistory?.length && verifiedMergeVersion !== version) return false;
        // Incremental interest updates do not advance the full-scan version.
        return row.version === version || (table === 'interest' &&
            Number.isSafeInteger(row.version) && row.version > version);
    };
}

// Never hold an IndexedDB transaction open across a network request.
export async function* rows(table) {
    const size = 100;
    let after;
    while (true) {
        const query = after === undefined ? table.toCollection() : table.where(':id').above(after);
        const batch = await query.limit(size).toArray();
        yield* batch;
        if (batch.length < size) return;
        after = batch.at(-1).id;
    }
}

export function imageURL(value) {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !url.hostname.endsWith('.doubanio.com')) return null;
        url.search = url.hash = '';
        return url.href;
    } catch {
        return null;
    }
}

export function checkHTTP(response) {
    if (!response.ok || response.redirected) {
        throw new TaskError('请求未成功，请核对目标账号后再试。', {
            stage: 'fetch', status: response.status, code: response.redirected ? 'response' : 'http'
        });
    }
}

export async function fetchImage(task, source) {
    const url = imageURL(source);
    if (!url) throw new TaskError('图片地址不受支持，已停止上传。');
    const response = await task.fetch(url, {credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'});
    checkHTTP(response);
    const file = await response.blob();
    if (!file.size || !/^image\/(jpeg|png|gif|webp|avif)$/.test(file.type)) {
        throw new TaskError('无法确认图片格式，已停止上传。');
    }
    return file;
}

function confirmed(data) {
    return [true, 1, '1', 'ok', 'success'].includes(data.result) || data.success === true ||
        data.r === 0 || data.r === '0' || data.code === 0 || data.code === '0';
}

// A 200 response can still be a login page, an error, or a changed API.
// Only advance progress on an explicit success, never copy server text to logs.
export async function checkedJSON(response, accepted = confirmed) {
    checkHTTP(response);
    const data = await response.json().catch(() => null);
    if (!data || data.error || data.err || data.success === false || [false, 0, '0'].includes(data.result) ||
        (data.r != null && ![0, '0'].includes(data.r)) || (data.code != null && ![0, '0'].includes(data.code)) ||
        !accepted(data)) {
        throw new TaskError('无法确认写入成功。请先在目标账号中核对，避免重复提交。', {
            stage: 'parse', status: response.status, code: 'response'
        });
    }
    return data;
}

export function reportSkips(task) {
    if (task.skipped) task.logger?.event?.('outboundSkipped', {count: task.skipped});
}

export class Migration extends Task {
    prepareDraft(record, minimum = 0, separateIntro = true) {
        if (!record.fulltext?.trim()) throw new TaskError('缺少正文，请先重新备份。');
        const body = this.parseHTML(record.fulltext, 'https://www.douban.com/').body;
        body.querySelectorAll('script, style, form, [hidden]').forEach(node => node.remove());
        const intro = separateIntro ? body.querySelector('div.introduction') : null;
        const introduction = intro?.textContent || '';
        intro?.remove();
        const draft = new Draft().feed(body);
        for (const {type, data} of Object.values(draft.entities)) {
            if (type === 'IMAGE') {
                const src = imageURL(data.src);
                if (!src) throw new TaskError('正文含有无法确认来源的图片，已停止迁移。');
                data.src = data.url = data.thumb = src;
            }
        }
        if (minimum > draft.count()) draft.addBlock('unstyled').write('='.repeat(minimum - draft.count())).end();
        return {draft, introduction};
    }

    async submit(url, fields) {
        const body = new URLSearchParams({ck: this.session.cookies.ck, ...fields});
        await checkedJSON(await this.fetch(url, {
            method: 'POST', body, redirect: 'error', headers: {'X-Requested-With': 'XMLHttpRequest'}
        }));
    }

    async migrate(table) {
        const current = await outboundFilter(this.storage, table);
        const records = this.storage[table];
        this.total = await records.count();
        this.skipped = 0;
        try {
            for await (const row of rows(records)) {
                if (!current(row) || row.removedBySource || !isPublic(row[table])) {
                    this.skipped++;
                    this.total--;
                    continue;
                }
                await this.publish(row);
                this.step();
            }
        } finally {
            reportSkips(this);
        }
    }
}

export class ContactMigration extends Migration {
    async migrateContacts(table, endpoint) {
        const version = (await currentSnapshot(this.storage, table))?.version;
        const records = this.storage[table];
        if (!version) {
            this.total = 0;
            this.skipped = await records.count();
            reportSkips(this);
            return;
        }
        const current = records.where({version});
        const size = await current.count();
        this.total = size;
        this.skipped = 0;
        const seen = new Set();
        try {
            for (let start = 0; start < size; start += 100) {
                const batch = await current.clone().offset(start).limit(100).toArray();
                for (const {user} of batch) {
                    const id = String(user?.id || user?.uid || '');
                    if (!/^[\w-][\w.-]*$/.test(id) || id === '0' || seen.has(id)) {
                        this.skipped++;
                        this.total--;
                        continue;
                    }
                    seen.add(id);
                    await this.submit(endpoint, {people: id});
                    this.step();
                }
            }
        } finally {
            reportSkips(this);
        }
    }
}
