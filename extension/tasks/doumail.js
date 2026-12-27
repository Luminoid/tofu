'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {SYSTEM, readSystemPage, SystemMessages} from './systemMail.js';
import {checkPage} from './profilePages.js';

const INBOX = 'https://www.douban.com/doumail/';
const HISTORY = 'https://www.douban.com/j/doumail/loadmore';
const PAGE_SIZE = 20;

function positiveID(value) {
    const number = Number(value);
    return /^\d+$/.test(value) && Number.isSafeInteger(number) && number > 0 ? number : null;
}

function link(value) {
    if (!value) return null;
    try {
        const url = new URL(value, INBOX);
        return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch {
        return null;
    }
}

function participantLink(value) {
    const href = link(value);
    if (!href) return null;
    const url = new URL(href);
    if (url.port || !['www.douban.com', 'm.douban.com', 'douban.com'].includes(url.hostname)) return null;
    url.protocol = 'https:';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
        if (!['target_id', 'to', 'user_id', 'uid'].includes(key)) url.searchParams.delete(key);
    }
    return url;
}

// A contact is the other participant. Never guess from a message ID, preview
// text or an arbitrary link. Only the number goes into the fixed history POST.
function participantID(row) {
    const ids = new Set();
    let system = false;
    function add(value) {
        const id = positiveID(value);
        if (id) ids.add(id);
    }
    function addLink(value) {
        const url = participantLink(value);
        if (!url) return;
        if (url.origin + url.pathname.replace(/\/?$/, '/') === SYSTEM) {
            system = true;
            for (const value of url.searchParams.values()) add(value);
            return;
        }
        add(url.pathname.match(/^\/(?:people|user|doumail(?:\/chat)?)\/(\d+)\/?$/)?.[1]);
        if (/^\/doumail(?:\/(?:chat|write))?(?:\/\d+)?\/?$/.test(url.pathname)) {
            for (const value of url.searchParams.values()) add(value);
        }
    }
    const fields = row.querySelectorAll('.operations .report, .operations .post_link, .operations [data-target-id], ' +
        '.operations [data-user-id], .operations input[name="target_id"], .pic, .pic a, .title .sender, .title .sender a, .title .url, ' +
        '.title > a[href*="/doumail/system"], :scope > a[href*="/doumail/system"]');
    const sources = [row, ...fields].filter(node => !node.closest('.title p, .title .abstract, .title .content'));
    for (const node of sources) {
        const data = node.dataset;
        if (node.matches('.operations .report, .operations .post_link')) add(data.id);
        if (node.matches('input[name="target_id"]')) add(node.value);
        for (const value of [data.targetId, data.target_id, data.userId, data.user_id, data.uid]) add(value);
        // A list item's generic data-id can belong to the last message.
        // Check trusted links even if an explicit participant field exists.
        addLink(data.slink);
        addLink(node.getAttribute('href'));
    }
    // Conflicting signals must never merge two people's histories.
    // Zero is reserved for the explicit system route. A blank or invalid
    // participant (including data-id="0" alone) never selects this thread.
    if (system) return ids.size ? null : 0;
    return ids.size === 1 ? ids.values().next().value : null;
}

function readContact(row) {
    const id = participantID(row);
    if (id === null) return null;
    const operation = row.querySelector('.operations .report, .operations .post_link');
    const profile = row.querySelector('.pic a[href], .title .sender a[href]');
    const time = row.querySelector('.title .time')?.textContent.trim() || '';
    const portrait = row.querySelector('.pic img');
    return {
        id,
        contact: {
            id, name: id === 0 ? '系统豆邮' : operation?.dataset.sname || portrait?.alt || profile?.textContent.trim() || '',
            url: id === 0 ? SYSTEM : participantLink(operation?.dataset.slink || profile?.getAttribute('href'))?.href || null,
            avatar: link(portrait?.getAttribute('src'))
        },
        time, rank: Date.parse(time) || 0,
        url: id === 0 ? SYSTEM : participantLink(row.querySelector('.title .url')?.getAttribute('href'))?.href || null,
        abstract: row.querySelector('.title p')?.textContent.trim() || ''
    };
}

function systemContact() {
    return {
        id: 0, url: SYSTEM, time: '', rank: 0, abstract: '',
        contact: {id: 0, name: '系统豆邮', url: SYSTEM, avatar: null}
    };
}

// Some inbox layouts put system notifications in the navigation, outside
// the conversation list. Ignore any links inside personal message previews.
function systemShortcut(doc) {
    for (const link of doc.querySelectorAll('a[href*="/doumail/system"]')) {
        if (link.closest('.doumail-list li, .abstract, .content, .chat, blockquote, .comment')) continue;
        const url = participantLink(link.getAttribute('href'));
        if (url && url.origin + url.pathname.replace(/\/?$/, '/') === SYSTEM && !url.search) {
            return systemContact();
        }
    }
}

function nextOffset(doc, start, size, page, hint) {
    if (!size) return null;
    const next = doc.querySelector('.paginator .next a, .paginator a.next, a[rel="next"]')
        || doc.querySelector('.paginator .thispage + a');
    if (next) {
        const target = link(next.getAttribute('href'));
        const url = target && new URL(target);
        const offset = url && positiveID(url.searchParams.get('start'));
        if (!url || url.origin + url.pathname.replace(/\/?$/, '/') !== INBOX || !offset || offset <= start || offset > start + Math.max(size, PAGE_SIZE)) {
            throw new TaskError('会话列表的下一页链接无效，请稍后重试。', {code: 'mailPagination'});
        }
        // Only carry the offset to the fixed endpoint, never the supplied URL.
        return offset;
    }
    // Older inboxes omit the next link. Page counts can be absent, infinite
    // placeholders or stale. Only a full page justifies probing another page.
    return size >= PAGE_SIZE && (!hint || page < hint) ? start + size : null;
}

function readHistory(json) {
    if (json?.err && !['0', 'false'].includes(json.err)) {
        // Classify locally. Neither the response nor its text goes into a log.
        const reason = typeof json.err === 'string' ? json.err : '';
        if (/频繁|过快|稍后再试|too many|rate limit/i.test(reason)) {
            throw new TaskError('豆瓣限制了请求频率，请稍后再继续。', {code: 'mailRate'});
        }
        if (/登[录陆]|验证|验证码|login|captcha/i.test(reason)) {
            throw new TaskError('请在豆瓣确认登录或完成验证后再继续。', {code: 'login'});
        }
        if (/权限|隐私|黑名单|注销|不存在|已删除|禁止访问|forbidden/i.test(reason)) {
            throw new TaskError('该会话不可访问，请在豆瓣检查会话是否可见。', {code: 'mailDenied'});
        }
        throw new TaskError('豆瓣返回了会话读取错误。请稍后重试。', {code: 'mailError'});
    }
    const more = [true, 1, '1', 'true'].includes(json?.more);
    if (typeof json?.html !== 'string' || (!more && ![false, 0, '0', 'false'].includes(json.more))) {
        throw new TaskError('消息响应格式异常，无法确认是否读完。', {code: 'mailFormat'});
    }
    // A template keeps returned message markup inert while it is inspected.
    const template = document.createElement('template');
    template.innerHTML = json.html;
    const elements = template.content.querySelectorAll('.split-line, .chat');
    if (!elements.length && (more || json.html.trim())) {
        throw new TaskError('消息页缺少可读取的消息，已停止翻页。', {code: more ? 'mailEmpty' : 'mailFormat'});
    }
    return {elements, more};
}

function readMessage(node, id, contact, date) {
    const content = node.querySelector('.content');
    if (!content) throw new TaskError('消息正文格式发生变化，无法完整保存。', {code: 'mailMessage'});
    const sender = node.querySelector('.pic img');
    const time = node.querySelector('.info .time')?.textContent.trim();
    content.querySelector('div.sender')?.remove();
    return {
        id, contact,
        sender: {
            avatar: link(sender?.getAttribute('src')), name: sender?.alt || '',
            url: link(node.querySelector('.pic a')?.getAttribute('href'))
        },
        datetime: [date, time].filter(Boolean).join(' '),
        content: content.innerHTML
    };
}

export default class Doumail extends Task {
    get name() {
        return '豆邮';
    }

    context() {
        return {
            page: this.page, conversation: this.conversation, batch: this.batch,
            completion: this.completion, total: this.total, messages: this.messages, discovered: this.discovered
        };
    }

    event(code, extra = {}) {
        this.logger?.event?.(code, {...this.context(), ...extra});
    }

    async request(url, init) {
        try {
            const response = await this.fetch(url, init);
            if (response.status !== 200) {
                throw new TaskError('豆邮请求失败（HTTP ' + response.status + '）。', {code: 'http', status: response.status});
            }
            return response;
        } catch (error) {
            throw TaskError.annotate(error, {...this.context(), stage: 'fetch'});
        }
    }

    async contacts() {
        const contacts = [];
        const known = new Set();
        let start = 0;
        let warned = false;
        let stalled = 0;
        let lastUnreadable;
        let shortcut;
        while (start !== null) {
            this.page++;
            const response = await this.request(INBOX + '?start=' + start);
            try {
                const doc = this.parseHTML(await response.text(), INBOX);
                checkPage(doc, this.page);
                const container = doc.querySelector('.doumail-list');
                const list = container?.querySelector(':scope > ul');
                const rows = list?.querySelectorAll(':scope > li') || [];
                shortcut ||= systemShortcut(doc);
                const region = list ?? container;
                const blankList = region && !region.children.length && !region.textContent.trim();
                const empty = /(?:没有|暂无|还没收到).{0,10}豆邮|豆邮(?:列表)?为空/.test(doc.querySelector('#content')?.textContent || '');
                if (!rows.length && !blankList && !empty) {
                    throw new TaskError('无法确认豆邮会话列表，请检查登录状态和页面内容。', {code: 'mailFormat'});
                }
                const rawHint = doc.querySelector('.paginator .thispage')?.dataset.totalPage;
                const hint = positiveID(rawHint);
                if (!warned && rawHint !== undefined && (!hint || hint > Number.MAX_SAFE_INTEGER / PAGE_SIZE)) {
                    this.event('mailEstimate');
                    warned = true;
                }
                const entries = [];
                let missing = 0;
                for (const row of rows) {
                    const contact = readContact(row);
                    if (contact) {
                        if (known.has(contact.id)) continue;
                        known.add(contact.id);
                    } else {
                        // Preserve the row's ordinal and keep it in the denominator.
                        // It is never persisted or submitted as target_id=0.
                        missing++;
                    }
                    entries.push({contact, page: this.page});
                }
                const count = entries.length;
                if (rows.length && !count) throw new TaskError('会话列表重复，已停止翻页。请稍后重试。', {code: 'mailRepeated'});
                // One unreadable page can be followed by valid conversations.
                // If the server repeats it or never advances to a usable row,
                // keep the partial list and report the outstanding failure.
                const markup = missing ? list.innerHTML : undefined;
                if (missing && markup === lastUnreadable) break;
                lastUnreadable = markup;
                stalled = missing && missing === count ? stalled + 1 : 0;
                contacts.push(...entries);
                this.discovered = contacts.length;
                if (missing) this.event('mailContact', {count: missing});
                this.event('mailList', {count, duplicates: rows.length - count});
                if (stalled >= 3) break;
                start = nextOffset(doc, start, rows.length, this.page, hint);
            } catch (error) {
                throw TaskError.annotate(error, {...this.context(), stage: 'parse', status: response.status});
            }
        }
        if (shortcut && !known.has(0)) {
            contacts.push({contact: shortcut, page: 1});
            this.discovered = contacts.length;
        }
        this.total = contacts.length;
        if (shortcut || known.has(0)) this.event('mailSystemFound');
        this.event('mailTotal');
        return contacts;
    }

    // Some inboxes omit the system thread even though its own page still
    // exists. Check that fixed URL only after finishing ordinary mail. A
    // redirect or a generic chat widget is not evidence of a system thread.
    async unlistedSystemPage() {
        const response = await this.fetch(SYSTEM, {redirect: 'manual'});
        if (response.type === 'opaqueredirect' || [404, 410].includes(response.status)) return null;
        if (response.status !== 200) throw new TaskError('无法读取系统豆邮。', {
            code: [401, 403, 418, 429].includes(response.status) ? 'login' : 'http',
            status: response.status, stage: 'fetch'
        });
        const doc = this.parseHTML(await response.text(), SYSTEM);
        checkPage(doc, 1);
        if ((response.url && response.url !== SYSTEM) ||
            (!doc.querySelector('.system-message, [data-target-id="0"], [data-target-id="system"], input[name=target_id][value="0"]') &&
                !/系统(?:豆邮|通知|消息)/.test(doc.title + (doc.querySelector('#content h1')?.textContent || '')))) return null;
        return doc;
    }

    async saveHistory(contact, firstPage) {
        const seen = new Set();
        const system = contact.id === 0 ? new SystemMessages() : null;
        let useWeb = !!system;
        let start = 0;
        let more = true;
        let date;
        this.batch = 0;
        while (more) {
            this.batch++;
            let result;
            if (useWeb) {
                const url = new URL(SYSTEM);
                if (start) url.searchParams.set('start', start);
                const response = firstPage ? null : await this.request(url.href, {redirect: 'error'});
                try {
                    const doc = firstPage ?? this.parseHTML(await response.text(), url.href);
                    firstPage = null;
                    result = readSystemPage(doc, start, this.batch);
                    useWeb = result.webNext;
                    if (result.dynamic) result = null;
                } catch (error) {
                    throw TaskError.annotate(error, {...this.context(), stage: 'parse', status: response?.status || 200});
                }
            }
            const response = result ? null : await this.request(HISTORY, {
                method: 'POST',
                redirect: 'error',
                body: new URLSearchParams({start, target_id: contact.id, ck: this.session.cookies.ck})
            });
            const messages = [];
            let size = 0;
            try {
                result ??= readHistory(await response.json());
                if (system && !result.elements.length && !result.empty) {
                    throw new TaskError('系统豆邮没有返回可核对的消息。', {code: 'mailEmpty'});
                }
                system?.occurrences.clear();
                more = result.more;
                for (const node of result.elements) {
                    if (node.classList.contains('split-line')) {
                        date = node.textContent.trim();
                        continue;
                    }
                    const id = positiveID(node.getAttribute('data') ?? node.dataset.id ?? node.dataset.mailId ??
                        node.id.match(/^(?:doumail|mail|chat|message)[-_](\d+)$/)?.[1]);
                    if (system) {
                        const message = system.read(node, id, date);
                        size++;
                        if (!seen.has(message.key)) {
                            seen.add(message.key);
                            messages.push(message);
                        }
                        continue;
                    }
                    if (!id) throw new TaskError('消息编号无效，无法完整保存。', {code: 'mailMessage'});
                    size++;
                    if (seen.has(id)) continue;
                    seen.add(id);
                    messages.push(readMessage(node, id, contact.id, date));
                }
                if (!size && (more || result.elements.length)) {
                    throw new TaskError('消息页为空，无法确认是否读完。', {code: 'mailEmpty'});
                }
                if (size && !messages.length) {
                    throw new TaskError('消息页重复，已停止翻页。请稍后重试。', {code: 'mailRepeated'});
                }
            } catch (error) {
                throw TaskError.annotate(error, {...this.context(), stage: 'parse', status: response?.status || 200});
            }
            // Every committed batch stays browsable if a later request fails.
            // Replaying a batch replaces its existing rows by message ID.
            const db = this.storage;
            try {
                // A replay can resolve every key from memory. Complete this
                // work before opening the transaction, then recheck ownership
                // inside it with the same lookup used for personal messages.
                if (system) await system.assignKeys(db, messages);
                await db.transaction('rw', db.doumailContact, db.doumail, async () => {
                    if (messages.length) {
                        const previous = await db.doumail.where(':id').anyOf(messages.map(message => message.id)).toArray();
                        if (previous.some(row => row && row.contact !== contact.id)) {
                            throw new TaskError('消息编号与其他会话冲突，已保留原记录。', {code: 'mailError'});
                        }
                        const history = new Map(previous.filter(row => row.mergeHistory).map(row => [row.id, row.mergeHistory]));
                        for (const message of messages) {
                            if (history.has(message.id)) message.mergeHistory = history.get(message.id);
                        }
                    }
                    if (!start) {
                        const prior = await db.doumailContact.get(contact.id);
                        if (prior?.mergeHistory) contact.mergeHistory = prior.mergeHistory;
                        await db.doumailContact.put(contact);
                    }
                    if (messages.length) await db.doumail.bulkPut(messages);
                });
            } catch (error) {
                throw TaskError.annotate(error, {...this.context(), stage: 'save'});
            }
            this.messages += messages.length;
            this.event('mailBatch', {count: messages.length, duplicates: size - messages.length});
            start = result.next ?? start + size;
        }
        this.step();
        this.event('mailSaved', {count: seen.size});
    }

    async run() {
        if (this.isOtherUser) throw new TaskError('不能备份其他用户的豆邮');
        this.total = this.discovered = this.messages = this.page = 0;
        this.conversation = this.batch = 0;
        const contacts = await this.contacts();
        let failed = 0;
        let missing = 0;
        let consecutive = 0;
        let first;
        if (contacts.length && !contacts.some(entry => entry.contact?.id === 0)) {
            contacts.push({contact: systemContact(), page: 1, probe: true});
        }
        for (const {contact, page, probe} of contacts) {
            if (probe && (failed || missing)) break;
            this.page = page;
            this.batch = 0;
            const firstPage = probe && await this.unlistedSystemPage();
            if (probe && !firstPage) {
                this.event('mailSystemMissing');
                break;
            }
            this.conversation++;
            if (probe) {
                this.total = this.discovered = this.conversation;
                this.event('mailSystemFound');
            }
            if (!contact) {
                first ??= {stage: 'parse', page, conversation: this.conversation, status: 200};
                missing++;
                continue;
            }
            try {
                await this.saveHistory(contact, firstPage);
                consecutive = 0;
            } catch (error) {
                const details = TaskError.diagnostic(error);
                const systemGap = contact.id === 0 && (['mailFormat', 'mailPagination', 'mailRepeated', 'mailEmpty', 'mailMessage'].includes(details.code)
                    || (details.code === 'http' && [404, 410].includes(details.status)));
                if (!systemGap && !['mailError', 'mailDenied'].includes(details.code)) throw error;
                // One inaccessible thread should not hide the rest of the inbox.
                // Stop consecutive errors to avoid repeatedly hitting a server limit.
                this.event(details.code === 'mailDenied' ? 'mailDenied' : 'mailWarning', {status: details.status});
                first ??= details;
                failed++;
                if (++consecutive >= 3) break;
            }
        }
        if (failed || missing) {
            this.page = first.page;
            this.conversation = first.conversation;
            this.batch = first.batch || 0;
            const reason = (missing ? missing + ' 个会话缺少有效编号或编号不一致。' : '') +
                (failed ? failed + ' 个会话读取失败。' : '');
            const message = reason + '首个问题在列表第 ' + first.page + ' 页。已完成 ' +
                this.completion + ' / ' + this.total + ' 个会话，请检查后继续。';
            const code = missing === this.total ? 'mailContact' : 'mailIncomplete';
            throw new TaskError(message, {...first, code, count: missing + failed,
                completion: this.completion, messages: this.messages});
        }
    }
}
