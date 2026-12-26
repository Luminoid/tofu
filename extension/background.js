// Tasks require a DOM and run in the visible service tab. Limit the existing
// mobile API rule to requests initiated by this extension.
chrome.runtime.onInstalled.addListener(details => {
    chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [1],
        addRules: [{
            id: 1,
            priority: 1,
            action: {
                type: 'modifyHeaders',
                requestHeaders: [{header: 'Referer', operation: 'set', value: 'https://m.douban.com/'}]
            },
            condition: {
                initiatorDomains: [chrome.runtime.id],
                urlFilter: '|https://m.douban.com/rexxar/api/',
                resourceTypes: ['xmlhttprequest']
            }
        }]
    });
    if (details?.reason === 'install') {
        return chrome.tabs.create({url: chrome.runtime.getURL('backup.html#restore')});
    }
});

// The worker has no access to the backup folder. A cached summary drives
// the badge, and the visible page verifies files before a manual reload.
function needsBackup(status) {
    return status?.state !== 'current' && status?.hasData !== false;
}

function updateBadge(warn) {
    return chrome.action?.setBadgeText({text: warn ? '!' : ''});
}

async function notifyUpdate() {
    const status = (await chrome.storage.local?.get('folderBackupStatus'))?.folderBackupStatus;
    const previous = (await chrome.storage.session?.get('folderUpdatePending'))?.folderUpdatePending;
    await chrome.storage.session?.set({folderUpdatePending: true});
    await updateBadge(needsBackup(status));
    if (previous || !status || !needsBackup(status)) return;
    const url = chrome.runtime.getURL('backup.html#update');
    const tabs = await chrome.runtime.getContexts?.({contextTypes: ['TAB']});
    if (!tabs?.some(tab => tab.documentUrl === url)) await chrome.tabs.create({url, active: false});
}

chrome.runtime.onUpdateAvailable?.addListener(() => notifyUpdate().catch(() => updateBadge(true)));

chrome.storage.local?.onChanged?.addListener(changes => {
    if (!changes.folderBackupStatus) return;
    return chrome.storage.session?.get('folderUpdatePending').then(({folderUpdatePending}) => {
        if (folderUpdatePending) return updateBadge(needsBackup(changes.folderBackupStatus.newValue));
    }).catch(() => {});
});
