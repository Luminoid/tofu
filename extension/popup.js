

const URL_OPTIONS = chrome.runtime.getURL('options.html');
const URL_ABOUT = URL_OPTIONS + '#about';
const URL_HELP = URL_OPTIONS + '#help';
const URL_BACKUP = chrome.runtime.getURL('backup.html');

class PopupMenu {
    constructor(selector) {
        this.element = document.querySelector(selector);
    }

    clickNew(event) {
        window.open(URL_BACKUP + '#new-task');
    }

    clickBackup(event) {
        window.open(URL_BACKUP);
    }

    clickService() {
        window.open(URL_OPTIONS + '#service');
    }

    clickSettings(event) {
        window.open(URL_OPTIONS);
    }

    clickHelp(event) {
        window.open(URL_HELP);
    }

    clickAbout(event) {
        window.open(URL_ABOUT);
    }

    static render() {
        let menu = new PopupMenu('.menu');
        // 绑定点击事件
        Zepto('.menu').on('click', '.menu-item[name]', event => {
            if (event.currentTarget.hasAttribute('disabled')) return false;
            let handle = menu['click' + event.currentTarget.getAttribute('name')];
            if (!handle) return false;
            handle.apply(menu, [event]);
            setTimeout(() => {
                window.close();
            }, 100);
        });
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    PopupMenu.render();
    let status;
    try {
        status = (await chrome.storage.local?.get('folderBackupStatus'))?.folderBackupStatus;
    } catch {
        // The full check runs in the backup page, never in the popup.
    }
    document.getElementById('popup-backup-status').hidden = status?.state === 'current' || status?.hasData === false;
});
