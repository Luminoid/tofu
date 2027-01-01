'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {removedSubject, subjectID, subjectImage} from '../interests.js';

const PAGE_SIZE = 50;

export default class Interest extends Task {
    compareInterest(previous, next) {
        const tags = item => JSON.stringify([...(item.tags || [])].sort());
        return previous.status === next.status && previous.comment === next.comment
            && previous.is_private === next.is_private && previous.privacy === next.privacy
            && previous.is_public === next.is_public && previous.visibility === next.visibility
            && previous.rating?.value === next.rating?.value
            && tags(previous) === tags(next);
    }

    async processInterest(interest, version, type) {
        const subject = Number(subjectID(interest));
        const id = Number(interest?.id);
        if (!Number.isSafeInteger(subject) || subject <= 0 || !Number.isSafeInteger(id) || id <= 0) {
            throw new TaskError('豆瓣返回了缺少条目标识的记录，请核对数据。');
        }
        const previous = await this.storage.interest.get({subject});
        const removed = removedSubject(interest, subject);
        if (removed) {
            // Keep the last readable subject and any stored interest fields
            // omitted by a stub. The row flag carries the current availability.
            const known = previous?.interest;
            const details = typeof interest.subject === 'object' ? interest.subject : null;
            interest = {...known, ...interest, subject: known?.subject ?? details ?? {id: subject}};
        } else if (!String(interest.subject.title ?? '').trim()) {
            // A changed response format is not evidence that a subject disappeared.
            throw new TaskError('豆瓣返回了不完整的条目资料，请稍后重试。');
        }
        const oldCover = subjectImage(previous?.interest?.subject);
        const cover = subjectImage(interest.subject);
        if (!cover && oldCover && !removed) {
            interest = {...interest, subject: {...interest.subject, cover_url: oldCover}};
        }
        if (this.incremental && previous?.id === id && this.compareInterest(previous.interest, interest)
            && (!cover || cover === oldCover)
            && Boolean(previous.removedBySource) === removed
            && previous.interest.create_time === interest.create_time
            && previous.interest.subject?.title === interest.subject.title) {
            this.step();
            return false;
        }
        const row = {id, subject, type, version, status: interest.status, interest};
        if (removed) row.removedBySource = true;
        if (previous) {
            if (previous.mergeHistory) row.mergeHistory = previous.mergeHistory;
            if (previous.recoveredFrom) row.recoveredFrom = previous.recoveredFrom;
            row.history = previous.history || {};
            if (previous.id !== id || !this.compareInterest(previous.interest, interest)) {
                row.history[previous.version] = previous.interest;
            }
            if (previous.id !== id) await this.storage.interest.delete(previous.id);
        }
        await this.storage.interest.put(row);
        this.step();
        return true;
    }

    async loadGroup(type, status) {
        const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + this.targetUser.id + '/interests');
        url.search = new URLSearchParams({
            type, status, ck: this.session.cookies.ck, count: PAGE_SIZE, for_mobile: 1
        });
        let start = 0;
        let total;
        let pages = 0;
        const visited = new Set();
        do {
            url.searchParams.set('start', start);
            const response = await this.fetch(url.href);
            const page = response.ok && await response.json().catch(() => null);
            if (!Array.isArray(page?.interests) || page.total == null
                || !Number.isSafeInteger(Number(page.total)) || Number(page.total) < 0) {
                throw new TaskError(`未能读取 ${type} / ${status} 的标记（HTTP ${response.status}）。请稍后再试。`);
            }
            if (start === 0) {
                total = Number(page.total);
                if (!this.incremental) this.total += total;
            }
            if (page.interests.length === 0 && start < total) {
                throw new TaskError('豆瓣返回了不完整的标记列表。');
            }
            let changed = false;
            await this.storage.transaction('rw', this.storage.interest, async () => {
                for (const interest of page.interests) {
                    if (visited.has(interest?.id)) throw new TaskError('豆瓣重复返回同一页标记，已停止。');
                    visited.add(interest?.id);
                    if (await this.processInterest(interest, this.jobId, type)) changed = true;
                }
            });
            // Some endpoints cap the page size below the requested limit.
            start += page.interests.length;
            // Recent updates are normally at the front. A full user-initiated
            // backup is still needed to catch older edits behind stable pages.
            if (this.incremental) {
                if (!changed) break;
                if (++pages >= 3 && start < total) {
                    throw new TaskError('本次更新较多，请手动新建完整备份。');
                }
            }
        } while (start < total);
    }

    async run() {
        this.total = 0;
        for (const type of ['movie', 'music', 'book', 'game', 'drama']) {
            for (const status of ['done', 'doing', 'mark']) {
                if (type === 'drama' && status === 'doing') continue;
                await this.loadGroup(type, status);
            }
        }
        // Partial scans never mark untouched entries as obsolete.
        if (!this.incremental) await this.storage.table('version').put({
            table: 'interest', version: this.jobId, updated: Date.now()
        });
        if (this.incremental) this.total = this.completion;
        this.complete();
    }

    get name() {
        return '影/音/书/游/剧';
    }
}
