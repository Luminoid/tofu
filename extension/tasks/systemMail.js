import TaskError from '../services/TaskError.js';

export const SYSTEM = 'https://www.douban.com/doumail/system/';
const clock = /^\d{1,2}:\d{2}(:\d{2})?$/;

function invalidPage() {
    return new TaskError('系统豆邮页面不完整，无法确认是否读完。', {code: 'mailFormat'});
}

function nextStart(href, start, size) {
    let url;
    try {
        url = new URL(href, SYSTEM);
    } catch {}
    const offset = url?.searchParams.get('start');
    if (!url || url.username || url.password || url.origin + url.pathname.replace(/\/?$/, '/') !== SYSTEM ||
        !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)) ||
        Number(offset) <= start || Number(offset) > start + size) {
        throw new TaskError('系统豆邮翻页地址无效。', {code: 'mailPagination'});
    }
    // Carry only the validated offset to the fixed system thread.
    return Number(offset);
}

// Older inboxes render the system thread directly. Newer ones can leave
// the messages to the same load-more interface as ordinary conversations.
export function readSystemPage(doc, start, page) {
    if (doc.querySelector('input[type="password"], #captcha_image, #captcha_solution') ||
        /登录|安全验证|访问过于频繁/.test(doc.title)) {
        throw new TaskError('请在豆瓣确认登录或完成验证后重试。', {code: 'login'});
    }
    const root = doc.querySelector('#content .article') || doc.querySelector('#content') || doc.body;
    // An inbox returned in place of the conversation contains only previews.
    if (root.querySelector('.doumail-list .operations .report, .doumail-list .title .url')) throw invalidPage();
    const targets = root.querySelectorAll('input[name="target_id"], [data-target-id]');
    for (const target of targets) {
        if (!['0', 'system'].includes(target.dataset.targetId ?? target.value)) throw invalidPage();
    }
    const elements = [...root.querySelectorAll('.split-line, .chat, .system-message, .mail-item, .doumail-item, .doumail-list > ul > li')]
        .filter(node => !node.parentElement?.closest('.chat, .system-message, .mail-item, .doumail-item, .doumail-list > ul > li'));
    const size = elements.filter(node => !node.classList.contains('split-line')).length;
    const pager = root.querySelector('.paginator');
    const current = pager?.querySelector('.thispage');
    if (current?.textContent.trim() && Number(current.textContent.trim()) !== page) throw invalidPage();
    const next = pager?.querySelector('.next a, a.next, a[rel="next"], .thispage + a') || root.querySelector('a[rel="next"]');
    const load = root.querySelector('.load-more, .loadmore, #loadmore, .more-chat, [data-more="1"]');
    const empty = !size && !start && /(?:暂无|没有|还没收到).{0,8}(?:豆邮|系统消息|系统通知)/.test(root.textContent);
    if (!size && !start && !empty && !pager &&
        (targets.length || load || root.querySelector('.chat-list, .chat-box, .doumail-chat, #chat, #chat-list'))) {
        return {dynamic: true, webNext: false};
    }
    if (!size && !empty) throw invalidPage();
    const last = current?.dataset.totalPage;
    if (last != null && (!Number.isSafeInteger(Number(last)) || Number(last) < page)) throw invalidPage();
    const offset = next ? nextStart(next.getAttribute('href'), start, size) : null;
    if (!offset && Number(last) > page) throw invalidPage();
    if (empty && (next || load)) throw invalidPage();
    return {elements, empty, next: offset, webNext: !!offset, more: !!offset || !!load};
}

export function keyOf(message) {
    if (message.systemId !== null) return String(message.systemId ?? message.id);
    return JSON.stringify([message.datetime, message.content, message.occurrence]);
}

export class SystemMessages {
    occurrences = new Map();
    // System mail shares a numeric primary key column with ordinary messages.
    // Use a separate range, check for existing keys, and honor the original
    // keys of restored system messages. No synthetic key goes to the server.
    next = 2 ** 52;

    read(node, id, date) {
        const content = node.querySelector('.content, .mail-content, .message-content, .title p, .bd .message');
        const time = node.querySelector('.info .time, time, .time, .date');
        const stamp = time?.getAttribute('datetime') || time?.title || time?.textContent.trim();
        if (!content || !stamp) throw new TaskError('系统豆邮缺少时间或正文。', {code: 'mailMessage'});
        const sender = content.querySelector('div.sender');
        const name = node.querySelector('.pic img')?.alt || sender?.textContent.trim() || '系统豆邮';
        sender?.remove();
        if (!content.textContent.trim() && !content.querySelector('img[src], a[href]')) throw invalidPage();
        const message = {
            contact: 0, systemId: id, sender: {name, url: SYSTEM, avatar: null},
            datetime: date && clock.test(stamp) ? date + ' ' + stamp : stamp,
            content: content.innerHTML
        };
        // Some static notifications have no server ID. Keep repeated notices
        // in the same minute distinct without storing a second copy of the body.
        if (id === null) {
            const value = JSON.stringify([message.datetime, message.content]);
            message.occurrence = this.occurrences.get(value) || 0;
            this.occurrences.set(value, message.occurrence + 1);
        }
        return {...message, key: keyOf(message)};
    }

    async assignKeys(db, messages) {
        if (!this.keys) {
            const prior = await db.doumailContact.get(0);
            if (prior && prior.url?.split(/[?#]/)[0]?.replace(/^http:/, 'https:').replace(/\/?$/, '/') !== SYSTEM) throw invalidPage();
            this.keys = new Map();
            for (const item of await db.doumail.where({contact: 0}).toArray()) {
                this.keys.set(keyOf(item), {id: item.id, datetime: item.datetime});
                this.next = Math.max(this.next, item.id + 1);
            }
        }
        for (const message of messages) {
            const prior = this.keys.get(message.key);
            if (prior) {
                message.id = prior.id;
                // Some load-more pages omit the date heading at a page break.
                if (clock.test(message.datetime) && prior.datetime?.endsWith(' ' + message.datetime)) {
                    message.datetime = prior.datetime;
                }
            } else {
                while (await db.doumail.get(this.next)) this.next++;
                if (!Number.isSafeInteger(this.next)) throw invalidPage();
                message.id = this.next++;
            }
            delete message.key;
        }
    }
}
