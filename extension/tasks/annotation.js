import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {checkAPI, checkPage, count, profileNames, profilePages, siteURL, verificationURL} from './profilePages.js';

const BOOK = 'https://book.douban.com';
const PAGE_SIZE = 50;
const incomplete = (message, context) =>
    new TaskError(message, {code: 'annotationIncomplete', stage: 'parse', ...context});

function addNote(notes, id, book, annotation, subject) {
    if (!id) throw incomplete('无法识别笔记。');
    const previous = notes.get(id);
    if (book && previous?.book && previous.book !== book) throw incomplete('无法确认笔记所属图书。');
    if (previous && book) {
        previous.book = book;
        previous.subject ||= subject;
    }
    if (!previous) notes.set(id, {book, annotation, subject});
}

function bookInfo(area, url, id) {
    if (!area) return;
    for (const a of area.querySelectorAll('a[href*="/subject/"]')) {
        const path = siteURL(a.getAttribute('href'), url)?.pathname;
        const book = count(path?.match(/^\/subject\/(\d+)\/?$/)?.[1]);
        if (!book || (id && id !== book)) continue;
        const title = a.textContent.trim() || a.title || a.querySelector('img')?.alt;
        if (title) return {id: String(book), title, url: BOOK + '/subject/' + book + '/'};
    }
}

// The web index sometimes labels a note's position only once, alongside
// the author and date. Do not interpret numbers in a chapter title, quotes,
// other notes, comments or page navigation as the page of this annotation.
function position(root) {
    const result = {};
    const metadata = '[data-page], [data-page-number], [data-chapter], input[name=page], input[name=chapter], ' +
        '.page, .chapter, .annotation-page, .annotation-info, .annotation-meta, .note-info, .meta, .pl, .info, ' +
        '.annotation-title, .annotation-hd, li, h1, h2, h3';
    const excluded = '#link-report, .annotation-content, .note-content, [itemprop="articleBody"], blockquote, ' +
        '.abstract, .comments, #comments, .paginator, nav, footer, .aside, aside';
    for (const node of [root, ...root.querySelectorAll(metadata)]) {
        if (node.closest(excluded)) continue;
        const {page, pageNumber, chapter} = node.dataset;
        const pageInput = node.matches('input[name=page]') ? node.value : page || pageNumber;
        const chapterInput = node.matches('input[name=chapter]') ? node.value : chapter;
        result.page ||= count(pageInput?.trim());
        result.chapter ||= chapterInput?.trim();
        if (node.querySelector(excluded + ', article, .annotation-item, .item')) continue;
        const label = node.textContent.trim();
        if (!label || label.length > 300) continue;
        const explicit = label.match(/页码\s*[:：]?\s*(?:第\s*)?(\d+)(?=\s|页|$)/) ||
            label.match(/^第\s*(\d+)\s*页/) ||
            (node.matches('.page, .annotation-page') && label.match(/^(\d+)\s*页?$/));
        result.page ||= count(explicit?.[1]);
        const heading = label.match(/章节\s*[:：]\s*(.+?)(?=页码\s*[:：]|第\s*\d+\s*页|\d{4}-\d\d-\d\d|\n|$)/);
        result.chapter ||= heading?.[1].trim() || (node.matches('.chapter') ? label : '');
    }
    return result;
}

function checkResponse(response, page) {
    if (verificationURL(response.url)) {
        throw new TaskError('请先确认登录。', {code: 'login', stage: 'fetch', page});
    }
    if (response.status === 404 || response.status === 410) throw incomplete('部分笔记暂时无法读取。', {page, status: response.status});
    if (!response.ok) throw new TaskError('读取笔记失败，请检查登录状态。', {
        code: [401, 403, 418, 429].includes(response.status) ? 'login' : 'http',
        stage: 'fetch', page, status: response.status
    });
}

export default class Annotation extends Task {
    get name() {
        return '笔记';
    }

    async readAPI(notes) {
        const url = new URL('https://m.douban.com/rexxar/api/v2/user/' + this.targetUser.id + '/annotations');
        url.search = new URLSearchParams({count: PAGE_SIZE, ck: this.session.cookies.ck, for_mobile: 1});
        let start = 0;
        let expected;
        const groups = new Set();
        for (let page = 1; ; page++) {
            url.searchParams.set('start', start);
            const response = await this.fetch(url.href);
            checkResponse(response, page);
            const text = await response.text();
            let data;
            try {
                data = JSON.parse(text);
            } catch {
                checkPage(this.parseHTML(text, url.href), page);
                throw incomplete('笔记列表格式异常。', {page});
            }
            checkAPI(data, page);
            const total = count(data?.total);
            const grouped = Array.isArray(data?.collections);
            const rows = grouped ? data.collections : data?.annotations;
            if (total === null || data.err || data.error || !Array.isArray(rows) ||
                (expected !== undefined && expected !== total) || start + rows.length > total) {
                throw incomplete('笔记列表格式或数量异常。', {page});
            }
            expected = total;
            if (grouped) this.expectedGroups = total;
            else this.minimum = Math.max(this.minimum, total);
            for (const row of rows) {
                const subject = row?.subject || row?.book;
                const book = count(subject?.id);
                const entries = grouped ? row?.annotations : [row];
                const key = grouped ? book : count(row?.id);
                if (!key || !book || groups.has(key) || !Array.isArray(entries) || !entries.length) {
                    throw incomplete('返回的笔记为空或重复。', {page});
                }
                groups.add(key);
                const declared = grouped ? count(row.annotations_count ?? row.annotation_count) : null;
                if (declared !== null) this.expectedBooks.set(book, declared);
                for (const entry of entries) {
                    const id = count(entry?.id);
                    if (notes.has(id)) throw incomplete('笔记编号重复。', {page});
                    addNote(notes, id, book, entry, subject);
                }
            }
            start += rows.length;
            if (start === total) break;
            if (!rows.length) throw incomplete('笔记列表提前结束。', {page});
        }
        // The grouped endpoint counts books, not individual annotations.
        if (!notes.size || !this.matchesCounts(notes)) throw incomplete('需要核对网页笔记。');
    }

    matchesCounts(notes) {
        const perBook = new Map();
        for (const {book} of notes.values()) {
            if (book) perBook.set(book, (perBook.get(book) || 0) + 1);
        }
        return notes.size >= this.minimum && perBook.size >= this.expectedGroups &&
            [...this.expectedBooks].every(([id, n]) => perBook.get(id) === n);
    }

    async readWeb(notes) {
        const books = new Map();
        let empty = false;
        const names = profileNames(this.targetUser);
        const visit = async (path, book) => {
            const visited = new Set();
            for await (const {area, url, page} of profilePages(this, BOOK, path, incomplete)) {
                const before = visited.size;
                for (const a of area.querySelectorAll('a[href*="/annotation/"]')) {
                    if (a.closest('.aside, aside, nav, footer, .paginator, .comments, blockquote, .annotation-content, #link-report')) continue;
                    const target = siteURL(a.getAttribute('href'), url);
                    const group = target?.pathname.match(/^\/people\/([^/]+)\/annotation\/(\d+)\/?$/);
                    if (!book && group && names.has(group[1])) {
                        const id = count(group[2]);
                        if (!id) continue;
                        const groupNode = a.closest('.item, .subject-item, li, tr, .book-item, .subject') || a.parentElement;
                        const info = bookInfo(groupNode, url, id);
                        const declared = count(a.textContent.match(/(\d+)\s*(?:条|篇|则)?\s*(?:读书)?笔记/)?.[1]);
                        if (declared !== null) this.expectedBooks.set(id, Math.max(declared, this.expectedBooks.get(id) || 0));
                        if (info || !books.has(id)) books.set(id, info);
                        visited.add('group/' + id);
                        continue;
                    }
                    const id = count(target?.pathname.match(/^\/annotation\/(\d+)\/?$/)?.[1]);
                    if (!id) continue;
                    const item = a.closest('.annotation-item, .annotation, .item, li, tr, article') || a;
                    const subject = books.get(book) || bookInfo(item, url, book);
                    const owner = book || count(subject?.id) || notes.get(id)?.book;
                    addNote(notes, id, owner, null, subject);
                    const entry = notes.get(id);
                    const label = position(item);
                    entry.page ||= label.page;
                    entry.chapter ||= label.chapter;
                    visited.add(id);
                }
                if (!visited.size && !book && page === 1 && /(?:还没有|没有|尚无|暂无|还没写过|尚未写过).{0,12}笔记|笔记\s*[(（]\s*0\s*[)）]/.test(area.textContent)) {
                    empty = true;
                } else if (visited.size === before) {
                    throw incomplete('无法确认网页上的笔记数量。', {page});
                }
            }
        };
        await visit('annotation/');
        let gap;
        for (const id of books.keys()) {
            try {
                await visit('annotation/' + id + '/', id);
            } catch (error) {
                if (TaskError.diagnostic(error).code !== 'annotationIncomplete') throw error;
                gap ??= error;
            }
        }
        if (gap) throw gap;
        if (!notes.size && !empty) throw incomplete('未能确认笔记列表。');
    }

    async saveNote(id, entry) {
        const {annotation} = entry;
        const url = new URL('/annotation/' + id + '/', BOOK);
        const response = await this.fetch(url.href);
        checkResponse(response);
        if (response.url && (new URL(response.url).origin !== BOOK ||
            new URL(response.url).pathname.replace(/\/$/, '') !== '/annotation/' + id)) {
            throw incomplete('笔记详情页地址异常。');
        }
        const doc = this.parseHTML(await response.text(), url.href);
        checkPage(doc);
        const body = doc.querySelector('#link-report, #annotation .note-content, .annotation-content, [itemprop="articleBody"]');
        if (!body || (!body.textContent.trim() && !body.querySelector('img[src]'))) throw incomplete('未能读取笔记正文。');
        const author = doc.querySelector('#annotation .author a[href*="/people/"], a[rel="author"][href*="/people/"]');
        if (author) {
            const href = author.getAttribute('href');
            const profile = siteURL(href, url) || siteURL(href, new URL('https://www.douban.com'));
            const uid = profile?.pathname.match(/^\/people\/([^/]+)\/?$/)?.[1];
            if (!profileNames(this.targetUser).has(uid)) throw incomplete('无法确认笔记作者。');
        }
        const previous = await this.storage.annotation.get(id);
        const sidebar = doc.querySelector('.aside .subject, .aside .book-info, .aside .subject-info, #annotation .book');
        const info = sidebar ? bookInfo(sidebar, url) : bookInfo(doc.querySelector('.aside'), url, entry.book);
        if (entry.book && info && count(info.id) !== entry.book) throw incomplete('笔记详情与图书不符。');
        const book = entry.book || count(info?.id) || count(previous?.subject);
        if (!book || (previous && count(previous.subject) !== book)) throw incomplete('无法确认笔记所属图书。');
        entry.book = book;
        const subject = (annotation && entry.subject) || previous?.annotation.subject || entry.subject || info ||
            (await this.storage.interest.get({subject: book}))?.interest.subject ||
            {id: String(book), title: '图书 ' + book, url: BOOK + '/subject/' + book + '/'};
        // A website-only entry has no reliable visibility signal. Do not
        // inherit an old public flag into the upload or migration snapshot.
        const detail = position(doc.querySelector('#content, main') || doc.body);
        const current = {
            ...(annotation || {visibility: 'unknown', rating: previous?.annotation.rating, abstract: previous?.annotation.abstract}),
            page: count(annotation?.page) || detail.page || entry.page || previous?.annotation.page,
            chapter: (typeof annotation?.chapter === 'string' && annotation.chapter.trim()) ||
                detail.chapter || entry.chapter || previous?.annotation.chapter,
            subject, id: String(id), url: url.href,
            title: annotation?.title || doc.querySelector('h1')?.textContent.trim() || previous?.annotation.title || '读书笔记',
            create_time: annotation?.create_time || doc.querySelector('time[datetime]')?.dateTime ||
                doc.querySelector('.pubtime, .create-time, .creation-time')?.textContent.trim() || previous?.annotation.create_time || '',
            fulltext: body.innerHTML
        };
        const row = {...previous, id, version: this.jobId, subject: book, annotation: current};
        if (previous && (previous.annotation.fulltext !== current.fulltext ||
            previous.annotation.page !== current.page || previous.annotation.chapter !== current.chapter)) {
            row.history = {...previous.history, [previous.version]: previous.annotation};
        }
        await this.storage.annotation.put(row);
        if (current.page) this.pages++;
        this.step();
    }

    async run() {
        const notes = new Map();
        this.minimum = count(this.targetUser.annotations_count ?? this.targetUser.annotation_count) || 0;
        this.expectedBooks = new Map();
        this.expectedGroups = 0;
        this.pages = 0;
        this.total = this.minimum;
        let gap;
        try {
            await this.readAPI(notes);
        } catch (error) {
            if (TaskError.diagnostic(error).code !== 'annotationIncomplete') throw error;
            this.logger?.event?.('annotationFallback', {count: notes.size});
            try {
                await this.readWeb(notes);
            } catch (failed) {
                if (TaskError.diagnostic(failed).code !== 'annotationIncomplete') throw failed;
                gap = failed;
            }
        }
        const declared = [...this.expectedBooks.values()].reduce((sum, n) => sum + n, 0);
        this.total = Math.max(this.minimum, notes.size, this.expectedGroups, declared);
        for (const [id, entry] of notes) {
            try {
                await this.saveNote(id, entry);
            } catch (error) {
                if (TaskError.diagnostic(error).code !== 'annotationIncomplete') throw error;
                gap ??= error;
            }
        }
        if (this.completion) this.logger?.event?.('annotationPages', {count: this.pages, total: this.completion});
        if (gap) throw gap;
        if (!this.matchesCounts(notes)) throw incomplete('未能读完全部笔记。');
        await this.storage.table('version').put({table: 'annotation', version: this.jobId, updated: Date.now()});
    }
}
