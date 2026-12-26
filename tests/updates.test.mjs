import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';

const url = path => 'chrome-extension://fixture/' + path;
const events = {};

async function worker(t, status) {
    const listen = key => ({addListener(callback) { events[key] = callback; }});
    const session = {};
    const tabs = [];
    const badges = [];
    const rules = [];
    globalThis.chrome = {
        runtime: {
            id: 'fixture', getURL: url, onInstalled: listen('install'), onUpdateAvailable: listen('update'),
            getContexts: async () => tabs.map(tab => ({documentUrl: tab.url})),
            reload() { assert.fail('The worker must never reload the extension automatically'); }
        },
        storage: {
            local: {get: async () => ({folderBackupStatus: status}), onChanged: listen('change')},
            session: {get: async () => session, set: async data => Object.assign(session, data)}
        },
        action: {setBadgeText: async ({text}) => badges.push(text)},
        tabs: {create: async tab => tabs.push(tab)},
        declarativeNetRequest: {updateDynamicRules: rule => rules.push(rule)}
    };
    t.after(() => { delete globalThis.chrome; });
    await import('../extension/background.js');
    return {events, tabs, badges, rules};
}

test('only a new installation opens the recovery page and the mobile request rule is preserved', async t => {
    const {events, tabs, rules} = await worker(t);
    await events.install({reason: 'install'});
    await events.install({reason: 'update'});
    assert.deepEqual(tabs, [{url: url('backup.html#restore')}]);
    assert.equal(rules.length, 2);
    assert.deepEqual(rules[0].addRules[0].condition.initiatorDomains, ['fixture']);
});

test('an update warns once without reloading, then clears the badge when a copy is current', async t => {
    const {events, tabs, badges} = await worker(t, {state: 'permission', hasData: true});
    await events.update();
    await events.update();
    assert.deepEqual(tabs, [{url: url('backup.html#update'), active: false}]);
    assert.equal(badges.at(-1), '!');
    await events.change({folderBackupStatus: {newValue: {state: 'current', hasData: true}}});
    assert.equal(badges.at(-1), '');
    await events.change({folderBackupStatus: {newValue: {state: 'pending', hasData: true}}});
    assert.equal(badges.at(-1), '!');
});

for (const status of [{state: 'off', hasData: false}, {state: 'current', hasData: true}]) {
    test('an update leaves ' + status.state + ' data alone when there is nothing to save', async t => {
        const {events, tabs, badges} = await worker(t, status);
        await events.update();
        assert.equal(tabs.length, 0);
        assert.deepEqual(badges, ['']);
    });
}

test('the popup offers checks and recovery even when there is no cached status', async t => {
    const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
    assert.match(html, /href="backup\.html#update"/);
    assert.match(html, /href="backup\.html#restore"/);
    let ready;
    const warning = {hidden: true};
    globalThis.document = {
        querySelector: () => ({}),
        getElementById: id => id === 'popup-backup-status' ? warning : null,
        addEventListener(name, callback) { if (name === 'DOMContentLoaded') ready = callback; }
    };
    globalThis.Zepto = () => ({on() {}});
    globalThis.chrome = {runtime: {getURL: url}, storage: {}};
    t.after(() => {
        delete globalThis.chrome;
        delete globalThis.document;
        delete globalThis.Zepto;
    });
    await import('../extension/popup.js');
    await ready();
    assert.equal(warning.hidden, false);
    chrome.storage.local = {get: async () => ({folderBackupStatus: {state: 'current'}})};
    await ready();
    assert.equal(warning.hidden, true);
});
