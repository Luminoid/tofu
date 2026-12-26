'use strict';
import Storage from './storage.js';
import FileSaver from './vendor/FileSaver.js';
import Service from "./service.js";
import {INTERESTS_FILENAME, serializeInterests} from './interests.js';
import {libraryChanged, withLibraryLock} from './services/FolderBackup.js';
import FolderPanel from './ui/FolderPanel.js';

const ACCOUNT_TEMPLATE = `\
<article class="media box account">
  <figure class="media-left">
    <p class="image is-64x64 avatar">
      <img src="">
    </p>
  </figure>
  <div class="media-content">
    <div class="content">
      <p>
        <strong class="username"></strong>
        <small class="user-symbol"></small><br>
        <small><span class="reg-time"></span> 加入</small><br>
        <small>备份数据更新于 <span class="backup-time"></span></small>
        <br>
      </p>
    </div>
    <div class="columns user-data"></div>
  </div>
  <div class="media-right">
    <button class="button is-link is-small export-interests">导出标记 JSON</button>
    <button class="delete" title="删除备份数据"></button>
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
                $account.data('user-id', account.userId);
                $account.appendTo($list);
            });
        }
    }

    static render() {
        let list = new AccountList('#accounts');
        list.load();
        $('#accounts').on('click', '.export-interests', async event => {
            const button = event.currentTarget;
            const userId = $(button).parents('.account').data('user-id');
            const storage = new Storage(userId);
            button.disabled = true;
            try {
                const rows = await storage.local.interest.toArray();
                if (!rows.length) {
                    alert('没有可导出的标记。请先备份「影/音/书/游/剧」。');
                    return;
                }
                if (!confirm(`将导出此账号的 ${rows.length} 条本地标记，包括私密和历史保留条目。请妥善保管文件。`)) return;
                const json = serializeInterests(rows);
                FileSaver.saveAs(new Blob([json], {type: 'application/json'}), INTERESTS_FILENAME);
            } catch (error) {
                alert(error.message);
            } finally {
                storage.local.close();
                button.disabled = false;
            }
        }).on('click', '.delete', async event => {
            let $account = $(event.target).parents('.account');
            let username = $account.find('.username').text();
            let userId = $account.data('user-id');
            if (!confirm(`删除「${username}」在浏览器中的数据并停止该账号的自动更新？原文件夹备份将保留并停止写入。要继续备份，请另选空文件夹。`)) return;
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
        }).on('click', '.account .media-left, .account .media-content', event => {
            let userId = $(event.currentTarget).parents('.account').data('user-id');
            location = 'explorer.html?' + userId;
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
