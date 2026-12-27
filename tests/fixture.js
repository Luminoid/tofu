const trace = message => fetch('/trace?' + encodeURIComponent(message));
const report = message => fetch('/failure?' + encodeURIComponent(message));
window.addEventListener('error', event => report(event.message));
window.addEventListener('unhandledrejection', event => report(event.reason?.stack || event.reason));
window.alert = report;
window.confirm = () => true;
window.showDirectoryPicker = async () => { throw new DOMException('Picker cancelled', 'AbortError'); };
let snapshot, refresh;
let comment = 'Hello';
const delay = window.setTimeout;
window.setTimeout = (callback, ms, ...args) => {
    if (ms === 24 * 60 * 60 * 1000) {
        refresh = callback;
        return 0;
    }
    return delay(callback, ms, ...args);
};
window.showSaveFilePicker = async options => {
    if (options.suggestedName !== 'douban-interests.json' || options.types[0].description !== '豆瓣标记 JSON') {
        return report('Unexpected interest snapshot destination');
    }
    return {
        async getFile() { return new Blob([]); },
        async createWritable() {
            return {
                async write(json) { snapshot = JSON.parse(json); },
                async close() {}
            };
        }
    };
};
// Browser storage keeps these JSON values across page navigation. Directory
// handles still have to survive real structured cloning through IndexedDB.
const allListeners = new Set();
function storageArea(storage, area) {
    const listeners = new Set();
    const keys = input => typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.keys(input ?? storage);
    function changed(changes) {
        if (!Object.keys(changes).length) return;
        for (const listener of listeners) listener(changes);
        for (const listener of allListeners) listener(changes, area);
    }
    return {
        async get(input) {
            const result = {};
            for (const key of keys(input)) {
                const value = storage.getItem(key);
                if (value !== null) result[key] = JSON.parse(value);
                else if (input && Object.hasOwn(input, key)) result[key] = input[key];
            }
            return result;
        },
        async set(data) {
            const changes = {};
            for (const [key, value] of Object.entries(data)) {
                if (key === 'backupJob' && value.state !== 'running') trace(value.state);
                const oldValue = JSON.parse(storage.getItem(key));
                storage.setItem(key, JSON.stringify(value));
                changes[key] = {oldValue, newValue: structuredClone(value)};
            }
            changed(changes);
        },
        async remove(input) {
            const changes = {};
            for (const key of keys(input)) {
                const old = storage.getItem(key);
                if (old === null) continue;
                storage.removeItem(key);
                changes[key] = {oldValue: JSON.parse(old)};
            }
            changed(changes);
        },
        onChanged: {addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn)}
    };
}
chrome.runtime = {getURL: path => new URL(path, location.href).href};
chrome.cookies = {get: async () => ({value: 'fake-verification'})};
chrome.storage = {
    sync: {get: (keys, callback) => callback({})},
    session: storageArea(sessionStorage, 'session'),
    local: storageArea(localStorage, 'local'),
    onChanged: {addListener: fn => allListeners.add(fn), removeListener: fn => allListeners.delete(fn)}
};
const original = window.fetch;
window.fetch = async (resource, init) => {
    const url = new URL(resource, location.href);
    if (url.origin === location.origin) return original(resource, init);
    if (url.hostname !== 'm.douban.com' || init.credentials !== 'include') throw new Error('unexpected request');
    if (url.pathname === '/mine/') return {ok: true, url: url.href, text: async () => '<input id="user" value="42">'};
    if (url.pathname.endsWith('/user/42')) return Response.json({id: '42', uid: 'demo', name: 'Demo'});
    if (url.pathname.endsWith('/interests')) {
        const interests = url.searchParams.get('type') === 'movie' && url.searchParams.get('status') === 'done'
            ? [{id: '23', subject: {id: '41', title: 'Sample'}, comment, status: 'done'}] : [];
        return Response.json({interests, total: interests.length});
    }
    throw new Error('unexpected request');
};

window.addEventListener('load', async () => {
    trace(location.pathname + location.hash);
    if (location.pathname === '/backup.html') {
        if (location.hash === '#new-task') {
            // Don't navigate away mid-upgrade on a completely new profile.
            const {default: Storage} = await import('/storage.js');
            const db = new Storage().global;
            await db.open();
            await db.account.count();
            db.close();
            document.querySelector('input[value=Interest]').checked = true;
            document.querySelector('#task-modal .button.new').click();
        } else {
            const {default: FileSaver} = await import('/vendor/FileSaver.js');
            FileSaver.saveAs = async (blob, filename) => {
                if (filename !== 'douban-interests.json') throw new Error('Unexpected interest download name');
                const json = await blob.text();
                if (blob.type !== 'application/json' || json !== sessionStorage.getItem('scheduledSnapshot')) {
                    throw new Error('Manual and scheduled JSON exports differ');
                }
                const items = JSON.parse(json);
                if (items.length !== 1 || items[0].id !== '41' || items[0].description !== 'Updated') {
                    throw new Error('Unexpected download');
                }
                trace('checking folder backup and recovery');
                const {checkFolder} = await import('/folder.js');
                await checkFolder();
                trace('checking deletion, scheduling and migration isolation');
                const {checkSafety} = await import('/safety.js');
                await checkSafety();
                trace('checking folder merge, conflicts and publication retry');
                const {checkMerge} = await import('/merge.js');
                await checkMerge();
                await fetch('/success');
            };
            const timer = setInterval(() => {
                const button = document.querySelector('.export-interests');
                if (button) {
                    clearInterval(timer);
                    if (!button.textContent.includes('导出标记 JSON')) return report('Unexpected interest export label');
                    button.click();
                }
            }, 100);
        }
    } else if (location.hash === '#service') {
        const {default: Service} = await import('/service.js');
        (await Service.getInstance()).requestInterval = 0; // All requests here are synthetic.
        const timer = setInterval(async () => {
            const message = document.querySelector('.job-message').textContent;
            if (message.includes('无法保存任务') || document.querySelector('.service-status').textContent === '未完成') return report(message);
            if (!message.includes('任务完成。')) return;
            clearInterval(timer);
            const watch = document.querySelector('#watch');
            if (watch.classList.contains('is-hidden')) return report('watch unavailable');
            if (!watch.textContent.includes('自动更新标记 JSON')) return report('Unexpected interest watch label');
            const {checkAutomaticFolder} = await import('/auto-folder.js');
            await checkAutomaticFolder();
            trace('starting watch');
            const confirm = window.confirm;
            let prompt;
            window.confirm = message => { prompt = message; return true; };
            watch.click();
            window.confirm = confirm;
            if (!prompt?.includes('每 24 小时')) return report('Missing daily interval in watch confirmation');
            for (let i = 0; i < 100 && !refresh; ++i) await new Promise(resolve => setTimeout(resolve, 100));
            if (snapshot?.[0]?.id !== '41') return report('missing initial watch snapshot');
            if (!refresh || !document.querySelector('#watch-status').textContent.includes('每 24 小时')) {
                return report('Missing daily refresh timer or status');
            }
            comment = 'Updated';
            trace('checking 24-hour refresh');
            const firstRefresh = refresh;
            refresh = undefined;
            await firstRefresh();
            if (snapshot?.[0]?.description !== 'Updated') return report('missing refresh');
            if (!refresh) return report('Daily refresh did not reschedule');
            sessionStorage.setItem('scheduledSnapshot', JSON.stringify(snapshot));
            await checkAutomaticFolder(true);
            trace('stopping watch');
            document.querySelector('#end-watch').click();
            const {default: Storage} = await import('/storage.js');
            const {unzipSync, strFromU8} = await import('/vendor/fflate.js');
            const files = unzipSync(await new Storage().dump(() => {}));
            if (!files['tofu[42].json'] || !files['tofu.json']) throw new Error('Incomplete ZIP');
            if (strFromU8(files['tofu.json']).includes('fake-verification')) throw new Error('Unexpected account state');
            trace('checking blocklist');
            const {checkBlocklist} = await import('/blocklist.js');
            await checkBlocklist();
            trace('checking broadcasts');
            const {checkStatusMarkup} = await import('/statusMarkup.js');
            await checkStatusMarkup();
            const {checkStatus} = await import('/status.js');
            await checkStatus();
            trace('checking mail');
            const {checkDoumail} = await import('/doumail.js');
            await checkDoumail();
            trace('checking albums');
            const {checkPhoto} = await import('/photo.js');
            await checkPhoto();
            trace('checking annotations');
            const {checkAnnotations} = await import('/annotation.js');
            await checkAnnotations();
            trace('checking lists');
            const {checkDoulist} = await import('/doulist.js');
            await checkDoulist();
            trace('checking partial backup and retry');
            const {checkCoverage} = await import('/coverage.js');
            await checkCoverage();
            location.href = '/backup.html';
        }, 100);
    }
});
