'use strict';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';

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
    function add(value) {
        const id = positiveID(value);
        if (id) ids.add(id);
    }
    function addLink(value) {
        const url = participantLink(value);
        if (!url) return;
        add(url.pathname.match(/^\/(?:people|user|doumail(?:\/chat)?)\/(\d+)\/?$/)?.[1]);
        if (/^\/doumail(?:\/(?:chat|write))?(?:\/\d+)?\/?$/.test(url.pathname)) {
            for (const value of url.searchParams.values()) add(value);
        }
    }
    const fields = row.querySelectorAll('.operations .report, .operations .post_link, .operations [data-target-id], ' +
        '.operations [data-user-id], .operations input[name="target_id"], .pic, .pic a, .title .sender, .title .sender a, .title .url');
    const sources = [row, ...fields].filter(node => !node.closest('.title p'));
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
    return ids.size === 1 ? ids.values().next().value : null;
}

function readContact(row) {
    const id = participantID(row);
    if (!id) return null;
    const operation = row.querySelector('.operations .report, .operations .post_link');
    const profile = row.querySelector('.pic a[href], .title .sender a[href]');
    const time = row.querySelector('.title .time')?.textContent.trim() || '';
    const portrait = row.querySelector('.pic img');
    return {
        id,
        contact: {
            id, name: operation?.dataset.sname || portrait?.alt || profile?.textContent.trim() || '',
            url: participantLink(operation?.dataset.slink || profile?.getAttribute('href'))?.href || null,
            avatar: link(portrait?.getAttribute('src'))
        },
        time, rank: Date.parse(time) || 0,
        url: participantLink(row.querySelector('.title .url')?.getAttribute('href'))?.href || null,
        abstract: row.querySelector('.title p')?.textContent.trim() || ''
    };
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
        while (start !== null) {
            this.page++;
            const response = await this.request(INBOX + '?start=' + start);
            try {
                const doc = this.parseHTML(await response.text(), INBOX);
                if (doc.querySelector('input[type="password"], #captcha_image, #captcha_solution')) {
                    throw new TaskError('请在豆瓣确认登录或完成验证后再继续。', {code: 'login'});
                }
                const container = doc.querySelector('.doumail-list');
                const list = container?.querySelector(':scope > ul');
                const rows = list?.querySelectorAll(':scope > li') || [];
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
        this.total = contacts.length;
        this.event('mailTotal');
        return contacts;
    }

    async saveHistory(contact) {
        const seen = new Set();
        let start = 0;
        let more = true;
        let date;
        this.batch = 0;
        while (more) {
            this.batch++;
            const response = await this.request(HISTORY, {
                method: 'POST',
                body: new URLSearchParams({start, target_id: contact.id, ck: this.session.cookies.ck})
            });
            const messages = [];
            let size = 0;
            try {
                const result = readHistory(await response.json());
                more = result.more;
                for (const node of result.elements) {
                    if (node.classList.contains('split-line')) {
                        date = node.textContent.trim();
                        continue;
                    }
                    const id = positiveID(node.getAttribute('data') ?? node.dataset.id);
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
                throw TaskError.annotate(error, {...this.context(), stage: 'parse', status: response.status});
            }
            // Every committed batch stays browsable if a later request fails.
            // Replaying a batch replaces its existing rows by message ID.
            const db = this.storage;
            try {
                await db.transaction('rw', db.doumailContact, db.doumail, async () => {
                    if (!start) await db.doumailContact.put(contact);
                    if (messages.length) await db.doumail.bulkPut(messages);
                });
            } catch (error) {
                throw TaskError.annotate(error, {...this.context(), stage: 'save'});
            }
            this.messages += messages.length;
            this.event('mailBatch', {count: messages.length, duplicates: size - messages.length});
            start += size;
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
        for (const {contact, page} of contacts) {
            this.page = page;
            this.conversation++;
            if (!contact) {
                first ??= {stage: 'parse', page, conversation: this.conversation, status: 200};
                missing++;
                continue;
            }
            try {
                await this.saveHistory(contact);
                consecutive = 0;
            } catch (error) {
                const details = TaskError.diagnostic(error);
                if (!['mailError', 'mailDenied'].includes(details.code)) throw error;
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
