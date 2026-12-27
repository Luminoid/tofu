import TaskError from '../services/TaskError.js';

export function count(value) {
    if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(value)) return null;
    return Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function profileNames(user) {
    return new Set([user.uid, user.id].filter(v => v && /^[\w-][\w.-]*$/.test(v)).map(String));
}

// Profile HTML can contain unrelated links, a base element and session parameters.
// Resolve against the requested page, then rebuild requests from verified IDs.
export function siteURL(value, base) {
    if (!value) return null;
    try {
        const url = new URL(value, base);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
            url.hostname !== base.hostname) return null;
        return url;
    } catch {
        return null;
    }
}

function samePath(candidate, url, user) {
    if (!candidate || candidate.origin !== url.origin) return false;
    const path = candidate.pathname.replace(/\/$/, '');
    const requested = url.pathname.replace(/\/$/, '');
    if (path === requested) return true;
    const match = path.match(/^\/people\/([^/]+)(\/.*)$/);
    return !!match && profileNames(user).has(match[1]) && requested.replace(/^\/people\/[^/]+/, '') === match[2];
}

export function verificationURL(value) {
    if (!value) return false;
    try {
        const url = new URL(value);
        return /^(?:accounts|sec)\.douban\.com$/.test(url.hostname) ||
            (/(^|\.)douban\.com$/.test(url.hostname) &&
                /^\/(?:accounts\/(?:login|passport)|login|captcha|misc\/captcha|sec\/verify)(?:\/|$)/.test(url.pathname));
    } catch {
        return false;
    }
}

// Only the single-broadcast endpoint can refuse optional enrichment while
// the authenticated timeline is still usable. Never relax a redirect, a
// challenge or a server instruction to wait.
export function directStatusDenial(url, response) {
    return response.status === 403 && url.origin === 'https://m.douban.com' &&
        /^\/rexxar\/api\/v2\/status\/[1-9]\d*$/.test(url.pathname) && !response.redirected &&
        (!response.url || response.url === url.href) &&
        !response.headers?.has('Retry-After') && !response.headers?.has('WWW-Authenticate') &&
        response.headers?.get('X-RateLimit-Remaining') !== '0';
}

function requiresVerification(reason) {
    return /登[录陆]|验证码|安全验证|频繁|访问受限|captcha|log\s*in|too many requests|rate.?limit/i.test(reason);
}

// A detail denial can contain HTML, plain text or a JSON error. Decode
// escaped characters before checking for a session-wide challenge.
export function statusDetailChallenge(body) {
    let data;
    try { data = JSON.parse(body); } catch {}
    const code = count(data?.code ?? data?.error?.code ?? data?.err?.code);
    const reason = data ? JSON.stringify(data) : body;
    return [401, 418, 429].includes(code) || requiresVerification(reason) ||
        /验证|异常请求|sign\s*in|password|unauthenticated|verification|session expired/i.test(reason);
}

// A 200 can be a login page or an API error. Never treat those responses
// as missing entries and continue requesting other sections of the account.
export function checkAPI(data, page) {
    if (!data || typeof data !== 'object') return;
    const code = count(data.code ?? data.error?.code ?? data.err?.code);
    const reason = [data.err, data.error, data.msg, data.message, data.error?.message, data.err?.message]
        .filter(value => typeof value === 'string').join(' ');
    if ([401, 403, 418, 429].includes(code) || requiresVerification(reason)) {
        throw new TaskError('请先在豆瓣确认登录或完成验证，稍后再试。', {code: 'login', stage: 'parse', page});
    }
}

export function checkPage(doc, page) {
    if (doc.querySelector('input[type=password], #captcha_image, #captcha_solution, form[action*="/captcha"]') ||
        /登[录陆]\s*豆瓣|豆瓣\s*登[录陆]|安全验证|访问过于频繁|异常请求/.test(doc.title)) {
        throw new TaskError('请先确认登录并完成验证后重试。', {code: 'login', stage: 'parse', page});
    }
}

export async function* profilePages(task, base, path, incomplete) {
    const name = profileNames(task.targetUser).values().next().value;
    if (!name) throw incomplete('无法确认个人主页。');
    const url = new URL('/people/' + name + '/' + path, base);
    let offset = 0;
    let key;
    const seen = new Set();
    for (let page = 1; ; page++) {
        const response = await task.fetch(url.href);
        if (verificationURL(response.url)) {
            throw new TaskError('个人列表需要登录或验证。', {code: 'login', stage: 'fetch', page, status: response.status});
        }
        if (response.status === 404 || response.status === 410) throw incomplete('未能读取个人列表。', {page, status: response.status});
        if (!response.ok || (response.url && !samePath(new URL(response.url), url, task.targetUser))) {
            throw new TaskError('个人列表请求异常，请检查登录状态。', {
                code: [401, 403, 418, 429].includes(response.status) ? 'login' : 'http',
                stage: 'fetch', page, status: response.status
            });
        }
        const doc = task.parseHTML(await response.text(), url.href);
        checkPage(doc, page);
        const area = doc.querySelector('#content .article, main .article, .article') || doc.querySelector('#content, main') || doc.body;
        const pager = area.querySelector('.paginator') || doc.querySelector('.paginator');
        const current = pager?.querySelector('.thispage');
        const number = count(current?.textContent.trim());
        const last = count(current?.dataset.totalPage);
        const signature = [...area.querySelectorAll('a[href]')].filter(a => !a.closest('.paginator'))
            .map(a => a.getAttribute('href').split(/[?#]/)[0]).join('\n');
        if ((current?.textContent.trim() && number !== page) ||
            (current?.hasAttribute('data-total-page') && (!last || last < page)) || seen.has(signature)) {
            throw incomplete('个人列表页码异常或页面重复。', {page});
        }
        seen.add(signature);
        yield {area, url, page, doc};
        const links = [...pager?.querySelectorAll('a[href]') || []];
        const next = pager?.querySelector('.next a, a.next, a[rel=next]') ||
            area.querySelector('a[rel=next]') || links.find(a => count(a.textContent.trim()) === page + 1);
        if (!next && !(last > page) && !links.some(a => count(a.textContent.trim()) > page)) return;
        const target = siteURL(next?.getAttribute('href'), url);
        const param = ['start', 'p', 'page'].find(k => target?.searchParams.has(k));
        const value = count(target?.searchParams.get(param));
        if (!samePath(target, url, task.targetUser) || !param || (key && key !== param) ||
            value <= offset || (param !== 'start' && value !== page + 1)) {
            throw incomplete('无法确认个人列表的下一页。', {page});
        }
        offset = value;
        key = param;
        url.searchParams.set(key, String(offset));
    }
}
