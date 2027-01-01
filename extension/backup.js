'use strict';
import Storage from './storage.js';
import FileSaver from './vendor/FileSaver.js';
import Service from "./service.js";
import {libraryChanged, withLibraryLock} from './services/FolderBackup.js';
import FolderPanel from './ui/FolderPanel.js';

const ACCOUNT_TEMPLATE = `\
<article class="box account">
  <div class="columns is-vcentered">
    <div class="column">
      <a class="media has-text-grey-dark browse-account">
        <figure class="media-left">
          <span class="image is-64x64 avatar"><img alt=""></span>
        </figure>
        <div class="media-content">
          <strong class="username"></strong>
          <small class="user-symbol"></small><br>
          <small><span class="reg-time"></span> 加入</small><br>
          <small>备份数据更新于 <span class="backup-time"></span></small>
        </div>
      </a>
    </div>
    <div class="column is-narrow">
      <div class="buttons is-right">
        <a class="button is-link export-data"><span class="icon" aria-hidden="true"><i class="fas fa-file-export"></i></span><span>导出数据</span></a>
        <button class="button is-white has-text-grey delete-backup" title="删除本地备份" aria-label="删除本地备份">
          <span class="icon" aria-hidden="true"><i class="far fa-trash-alt"></i></span>
        </button>
      </div>
    </div>
  </div>
</article>`;


class AccountList {
    constructor(selector) {
        this.element = document.querySelector(selector);
    }

    async load() {
        const storage = new Storage();
        let accounts;
        try {
            accounts = await storage.global.account.toArray();
        } catch {
            this.element.textContent = '无法读取账号列表，请稍后刷新。';
            return;
        } finally {
            storage.global.close();
        }
        this.element.replaceChildren();

        if (accounts.length > 0) {
            let $list = $(this.element);
            accounts.forEach(account => {
                let $account = $(ACCOUNT_TEMPLATE);
                $account.find('.image.avatar>img').attr('src', account.userInfo?.avatar || '');
                $account.find('.username').text(account.username);
                $account.find('.user-symbol').text('@' + account.userSymbol);
                $account.find('.reg-time').text(account.userInfo?.reg_time || '');
                $account.find('.backup-time').text(new Date(account.updated).toLocaleString());
                const url = 'explorer.html?' + account.userId;
                $account.find('.browse-account').attr('href', url);
                $account.find('.export-data').attr('href', url + '&export').attr('aria-label', '导出数据，' + account.username);
                $account.find('.delete-backup').attr('aria-label', '删除本地备份，' + account.username);
                $account.data('user-id', account.userId);
                $account.appendTo($list);
            });
        }
    }

    static render() {
        let list = new AccountList('#accounts');
        list.load();
        $('#accounts').on('click', '.delete-backup', async event => {
            let $account = $(event.currentTarget).parents('.account');
            let username = $account.find('.username').text();
            let userId = $account.data('user-id');
            if (!confirm(`要删除「${username}」在浏览器中的数据吗？豆伴会停止为该账号自动导出标记。原文件夹备份将保留并停止写入。要继续备份，请另选空文件夹。`)) return;
            const button = event.currentTarget;
            button.disabled = true;
            try {
                const service = await Service.getInstance();
                if (!await service.deleteBackup(userId)) {
                    alert('删除失败，请刷新后重试。');
                    return;
                }
                $account.remove();
                await folders.refresh();
            } catch {
                alert('未能完成删除。请等待其他任务结束，刷新后确认。');
            } finally {
                button.disabled = false;
            }
        });
        return list;
    }
}


class TaskModal {
    constructor(selector) {
        this.element = document.querySelector(selector);
        this.userHomepageInput = this.element.querySelector('input[name="user-homepage"]');
    }

    static init() {
        let modal = new TaskModal('#task-modal');
        TaskModal.instance = modal;
        const showTask = () => {
            if (location.hash === '#new-task') modal.open();
        };
        showTask();
        window.addEventListener('hashchange', showTask);

        modal.element.querySelectorAll('.cancel').forEach(item => {
            item.addEventListener('click', () => {
                modal.close();
                if (location.hash === '#new-task') location.hash = '';
            });
        });

        modal.element.querySelector('.select-all').addEventListener('change', event => {
            modal.element.querySelectorAll('input[name="task"]').forEach(item => {
                if (!item.hasAttribute('disabled') && item.value !== 'Files') {
                    item.checked = event.target.checked;
                }
            });
        });

        modal.element.querySelector('.enable-target-user').addEventListener('click', event => {
            let doumailCheckbox = modal.element.querySelector('input[value="Doumail"]');
            let blacklistCheckbox = modal.element.querySelector('input[value="Blacklist"]');
            if (event.target.checked) {
                modal.userHomepageInput.removeAttribute('disabled');
                doumailCheckbox.checked = false;
                blacklistCheckbox.checked = false;
                doumailCheckbox.setAttribute('disabled', '');
                blacklistCheckbox.setAttribute('disabled', '');
            } else {
                modal.userHomepageInput.setAttribute('disabled', '');
                doumailCheckbox.removeAttribute('disabled');
                blacklistCheckbox.removeAttribute('disabled');
            }
        });

        modal.element.querySelector('.button.new').addEventListener('click', async event => {
            const button = event.currentTarget;
            const targetUserId = modal.enableTargetUser ? modal.targetUserId : null;
            if (modal.enableTargetUser && !targetUserId) {
                alert('请输入正确的用户主页地址。');
                return;
            }
            button.disabled = true;
            try {
                if (await modal.createJob(targetUserId)) {
                    modal.close();
                    location.href = chrome.runtime.getURL('options.html#service');
                }
            } catch (error) {
                alert(error.message);
            } finally {
                button.disabled = false;
            }
        });

        return modal;
    }

    async createJob(targetUserId = null) {
        let checkedTasks = this.element.querySelectorAll('input[name="task"]:checked');
        if (checkedTasks.length === 0) {
            alert('请勾选要备份的项目。');
            return null;
        }

        let tasks = new Array(checkedTasks.length);
        for (let i = 0; i < checkedTasks.length; i ++) {
            tasks[i] = {
                name: checkedTasks[i].value,
            };
        }
        const service = await Service.getInstance();
        return service.createJob(targetUserId, null, tasks);
    }

    open() {
        this.element.classList.add('is-active');
    }

    close() {
        this.element.classList.remove('is-active');
    }

    get targetUserId() {
        let matches = this.userHomepageInput.value.match(/^https:\/\/www\.douban\.com\/people\/([^\/]+)\/?$/);
        if (matches) {
            return matches[1];
        }
        return null;
    }

    get enableTargetUser() {
        return this.element.querySelector('.enable-target-user').checked;
    }
}

class BackupDbModal {
    constructor(selector) {
        this.element = document.querySelector(selector);
        this.progressBar = this.element.querySelector('progress');
        this.message = this.element.querySelector('p');
    }

    open(message) {
        this.element.classList.add('is-active');
        this.message.innerText = message;
    }

    close() {
        this.element.classList.remove('is-active');
        this.message.innerText = '';
    }

    onProgress(progress) {
        this.progressBar.value = parseInt(progress * 100);
    }
}

class Toolbar {
    reload() {
        location.hash = '';
        location.reload();
    }

    newTask() {
        TaskModal.instance.open();
    }

    static render() {
        let toolbar = new Toolbar();
        $('#reload').click(() => toolbar.reload());
        $('#new-task').click(() => toolbar.newTask());
        $('#backup-db').click(async () => {
            if (!confirm('将下载全部账号的数据，包括私密标记和豆邮。ZIP 未加密，请妥善保管。数据较多时可能需要几分钟。是否继续？')) return;
            let modal = new BackupDbModal('#backup-db-modal');
            try {
                modal.open('正在备份数据库。请不要关闭当前窗口');
                const data = await withLibraryLock(() => new Storage().dump(progress => modal.onProgress(progress)));
                FileSaver.saveAs(new Blob([data], {type: 'application/zip'}), 'tofu-db-backup.zip');
            } catch {
                alert('无法下载备份，请等待其他任务结束并检查浏览器存储空间。');
            } finally {
                modal.close();
            }

        });
        $('#restore-db').change(async function () {
            let dbFile = this.files[0];
            this.value = '';
            if (!dbFile || !confirm('只导入本机尚未备份的账号，已存在的账号将跳过。请确认 ZIP 来源可信。是否恢复？')) return;
            let modal = new BackupDbModal('#backup-db-modal');
            try {
                modal.open('正在恢复数据库。请不要关闭当前窗口');
                const {successes, failures} = await withLibraryLock(async () => {
                    const buffer = new Uint8Array(await dbFile.arrayBuffer());
                    const result = await new Storage().restore(buffer, progress => modal.onProgress(progress));
                    if (result.successes.length) await libraryChanged();
                    return result;
                });
                await accounts.load();
                await folders.refresh();
                const skipped = failures.filter(item => item.error === '数据库已存在').length;
                alert(`恢复了 ${successes.length} 个账号，跳过 ${skipped} 个已有账号，失败 ${failures.length - skipped} 个。`);
            } catch {
                alert('恢复未完成。请检查 ZIP 文件是否完整，并等待其他任务结束后重试。');
            } finally {
                modal.close();
            }
        });
    }
}

const accounts = AccountList.render();
const folders = new FolderPanel(() => accounts.load());
TaskModal.init();
Toolbar.render();
