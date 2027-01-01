import Settings from './settings.js';
import Service, {diagnosticEntries, isDiagnosticProblem, SERVICE_SETTINGS} from './service.js';
import {TASK_FILES_SETTINGS} from './tasks/files.js';
import Notification from './ui/notification.js';
import TabPanel from './ui/tab.js';
import {checkin} from './services/Job.js';
import InterestWatch from './services/InterestWatch.js';


class AccountPanel {
    constructor(successSelector, errorSelector) {
        this.panel = document.querySelector(successSelector);
        this.error = document.querySelector(errorSelector);
    }

    async load() {
        const URL_LOGOUT = 'https://www.douban.com/accounts/logout?ck={ck}';

        const {userInfo, cookies: {ck}} = await checkin(url => fetch(url, {
            credentials: 'include', signal: AbortSignal.timeout(30000)
        }));
        const avatar = document.createElement('img');
        if (userInfo.avatar) avatar.src = userInfo.avatar;
        this.panel.querySelector('.media-left>.image').replaceChildren(avatar);
        this.panel.querySelector('.media-content [name="name"]').innerText = userInfo.name;
        this.panel.querySelector('.media-content [name="symbol"]').innerText = '@' + userInfo.uid;
        this.panel.querySelector('.media-content [name="reg-time"]').innerText = userInfo.reg_time;
        this.panel.querySelector('.media-content [name="intro"]').innerText = userInfo.intro;
        let logoutLink = this.panel.querySelector('.button[name="logout"]');
        logoutLink.setAttribute('href', URL_LOGOUT.replace('{ck}', ck));
        logoutLink.onclick = event => {
            if (!confirm('确定要退出当前账号的登录状态吗？')) {
                event.preventDefault();
            }
        };
        let collectionPanel = this.panel.querySelector('.media-content [name="collection"]');
        collectionPanel.replaceChildren();
        let collection = {
            '关注': {key: 'following_count', url: 'https://www.douban.com/contacts/list'},
            '被关注': {key: 'followers_count', url: 'https://www.douban.com/contacts/rlist'},
            '日记': {key: 'notes_count', url: 'https://www.douban.com/mine/notes'},
            '相册': {key: 'photo_albums_count', url: 'https://www.douban.com/mine/photos'},
            '小组': {key: 'joined_group_count', url: 'https://www.douban.com/group/mine'},
            '广播': {key: 'statuses_count', url: 'https://www.douban.com/mine/statuses'},
            '豆列': {key: 'owned_doulist_count', url: 'https://www.douban.com/mine/doulists'},
        };
        for (let item in collection) {
            let column = document.createElement('DIV');
            let url = collection[item].url;
            let key = collection[item].key;
            column.classList.add('column');
            column.innerHTML = `<p class="has-text-centered is-size-7"><a href="${url}" target="_blank">${Number(userInfo[key]) || 0}<br>${item}</a></p>`
            collectionPanel.appendChild(column);
        }
        this.error.classList.add('is-hidden');
        this.panel.classList.remove('is-hidden');
    }

    static async render() {
        let panel = new AccountPanel('#account',
            '#account-error');
        try {
            await panel.load();
        } catch {
            panel.panel.classList.add('is-hidden');
            panel.error.classList.remove('is-hidden');
        }
    }
}


class Control {
    constructor(name) {
        this.name = name;
        this.element = document.querySelector(`[name="${name}"]`);
    }

    set value(value) {
        this.element.value = value;
    }

    get value() {
        return this.element.value;
    }
}


class GeneralPanel {
    constructor(selector, settings, defaults) {
        this.panel = document.querySelector(selector);
        this.settings = settings;
        this.defaults = defaults;

        let BoolSwitch = class extends Control {
            constructor(name) {
                super(name);
                new Switchery(this.element);
            }

            set value(value) {
                $(this.element).prop('checked', value).trigger('change');
            }

            get value() {
                return this.element.checked;
            }
        };

        let TimeInput = class extends Control {
            set value(value) {
                this.element.value = value / 1000;
            }

            get value() {
                return parseInt(parseFloat(this.element.value) * 1000);
            }
        };

        let TextInput = class extends Control {
            set value(value) {
                value && (this.element.value = value);
            }

            get value() {
                return this.element.value || '';
            }
        };

        const CONTROL_METAS = [
            //{name: 'assistant.enable', type: BoolSwitch},
            {name: 'service.debug', type: BoolSwitch},
            {name: 'service.requestInterval', type: TimeInput},
            {name: '同步图片.cloudName', type: TextInput},
        ];

        this.controls = {};
        for (let {name, type} of CONTROL_METAS) {
            let control = this.controls[name] = new type(name);
            control.value = settings[name];
        }

        this.saveButton = document.querySelector('.button[name="save"]');
        this.resetButton = document.querySelector('.button[name="reset"]');

        this.saveButton.addEventListener('click', async () => {
            for (let name in this.controls) {
                this.settings[name] = this.controls[name].value;
            }
            await this.save(this.settings);
        });

        this.resetButton.addEventListener('click', async () => {
            for (let name in this.controls) {
                this.controls[name].value = this.defaults[name];
            }
            await this.save(this.defaults);
        });
    }

    async save(settings) {
        try {
            await Settings.save(settings);
            const service = await Service.getInstance();
            await service.loadSettings();
            Notification.show('保存成功');
        } catch (e) {
            Notification.show('保存失败', {type: 'danger'});
        }
    }

    static async render() {
        let settings = await Settings.load(SERVICE_SETTINGS, TASK_FILES_SETTINGS);
        let defaults = Object.assign({}, SERVICE_SETTINGS, TASK_FILES_SETTINGS);
        return new GeneralPanel('.page-tab-content[name="general"]', settings, defaults);
    }
}


const TEMPLATE_TASK = `\
<tr>
  <td class="task-name"></td>
  <td><progress class="progress is-info"></progress></td>
</tr>`;

const diagnosticStages = {
    fetch: '请求', parse: '解析', save: '保存', login: '登录', profile: '读取账号资料', task: '执行任务'
};
const diagnosticLabels = {
    folderSaved: '文件夹备份已更新', folderPermission: '文件夹需要重新授权，请打开「浏览备份」',
    folderFailure: '文件夹备份未更新，本地数据已保留。请在「浏览备份」检查',
    started: '开始备份', resumed: '继续未完成的项目', completed: '备份完成',
    taskStarted: '开始处理', taskCompleted: '处理完成', progress: '处理进度',
    timeout: '请求超时', network: '网络错误', http: '服务器返回错误', login: '需要登录、验证或稍后重试',
    response: '返回内容异常', parse: '无法解析页面', storage: '本地读写失败', quota: '存储空间不足',
    runtime: '运行错误', task: '任务未完成', stopped: '已停止', interrupted: '已中断',
    info: '操作完成', warning: '操作未成功，请检查当前项目',
    photoIncomplete: '相册读取不完整，请核对后重试', outboundSkipped: '已跳过不符合条件的项目',
    photoFallback: '相册列表与主页不符，正在从个人相册网页补查',
    photoListInvalid: '相册接口未返回可核对的列表',
    photoMetadata: '相册编号、链接或照片数量异常',
    photoCountMismatch: '相册或照片数量未能核对',
    annotationFallback: '正在从读书笔记网页核对记录',
    annotationPages: '笔记页码核对结果',
    annotationIncomplete: '未能读完笔记，已保留本地记录',
    doulistFallback: '豆列接口未能确认数量，正在核对个人豆列页',
    doulistRedirect: '豆列页面跳转到无法确认的地址，已跳过该页',
    doulistOwned: '创建的豆列', doulistFollowing: '收藏的豆列',
    doulistPage: '正在读取豆列条目', doulistSaved: '豆列已保存', doulistSummary: '豆列核对结果',
    doulistDirectory: '无法确认个人豆列目录', doulistConflict: '豆列分类、所属账号或条目归属不符',
    doulistUnavailable: '豆列暂时无法访问', doulistMarkup: '无法识别豆列内容',
    doulistItemInvalid: '豆列条目无法读取或缺少编号', doulistPagination: '豆列分页重复或页码无效',
    doulistCount: '豆列条目数量不符',
    verificationRedirect: '请求转到了登录或验证页面',
    doulistIncomplete: '未能读完豆列，已保留本地记录',
    statusPage: '接口广播已保存', statusWebPage: '网页广播已保存',
    statusFallback: '接口未能确认已读完，改用个人广播网页补查',
    statusRepeated: '广播页或翻页位置重复', statusFormat: '无法完整识别广播页面',
    statusDetailCheck: '广播详情补查', statusDetailGap: '补查后仍缺少广播详情',
    statusDetailDeferred: '单条广播详情访问受限，本次停止补查详情，继续读取列表',
    statusPartial: '已读完广播列表，1 条待核对，已保留可用记录',
    statusWebSummary: '广播内容核对结果',
    statusIncomplete: '本次未能读完广播，已保留保存成功的记录',
    mailList: '读取会话列表', mailTotal: '会话统计完成', mailSaved: '会话已保存', mailBatch: '消息批次已保存',
    mailEstimate: '网站提供的页数异常，按实际会话统计',
    mailSystemFound: '已找到系统豆邮', mailSystemMissing: '未能确认系统豆邮入口，已保留旧通知',
    mailWarning: '豆瓣返回会话错误，该会话未完成', mailError: '读取会话失败',
    mailDenied: '无法访问该会话，请在豆瓣检查访问权限', mailRate: '访问过于频繁，请稍后继续',
    mailRepeated: '页面重复，已停止翻页', mailEmpty: '消息页为空，无法确认是否读完',
    mailFormat: '返回内容格式异常，无法确认是否读完', mailPagination: '会话翻页链接无效',
    mailContact: '缺少有效的会话编号或编号冲突', mailMessage: '消息编号或正文异常', mailIncomplete: '部分会话未完成，以下为首个失败位置'
};
const requestLabels = {
    login: '登录检查', profile: '账号资料', api: '数据接口', page: '网页', upload: '图片上传',
    mailList: '会话列表', mailHistory: '消息记录', statusList: '广播列表', statusDetail: '广播详情',
    mailSystem: '系统豆邮', albumIndex: '个人相册网页', annotationIndex: '笔记列表',
    photo_albums: '相册列表接口', annotations: '笔记列表接口', albumPage: '相册内容', photoDetail: '照片详情',
    owned_doulists: '创建的豆列接口', following_doulists: '收藏的豆列接口', doulistIndex: '个人豆列网页',
    annotationDetail: '笔记正文', doulistItems: '豆列内容',
    statusWeb: '广播网页', other: '其他请求'
};
const logTime = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'short', timeStyle: 'medium', hour12: false});

function diagnosticLine(event) {
    const {time, task, page, stage, status, code, requests, elapsed, conversation, batch, completion, total, count, messages} = event;
    const mail = task === 'doumail';
    const parts = [logTime.format(time), Service.taskLabel(task)];
    if (code === 'request') {
        parts.push('请求 #' + requests, event.method + ' ' + (requestLabels[event.operation] || '其他请求'));
    } else {
        if (stage) parts.push(diagnosticStages[stage]);
        parts.push(diagnosticLabels[code] || '任务事件');
    }
    if (task === 'doulist' && event.list) parts.push('第 ' + event.list + ' 个豆列');
    if (page && !['taskCompleted', 'mailTotal'].includes(code)) parts.push((mail ? '列表' : '') + '第 ' + page + ' 页');
    if (conversation && code !== 'taskCompleted') parts.push('第 ' + conversation + ' 个会话');
    if (batch && code !== 'taskCompleted') parts.push('消息第 ' + batch + ' 批');
    if (status) parts.push('HTTP ' + status);
    else if (code === 'request') parts.push('未收到响应');
    if (code === 'mailList') parts.push('本页新增 ' + count + ' 个会话', '累计 ' + event.discovered + ' 个');
    if (code === 'mailContact' && count) parts.push('有 ' + count + ' 个会话无法识别');
    if (code === 'outboundSkipped') parts.push('已跳过 ' + count + ' 项');
    if (code === 'statusPage' || code === 'statusWebPage') parts.push('本页新增 ' + count + ' 条');
    if (code === 'verificationRedirect') parts.push(requestLabels[event.operation]);
    if (code === 'statusDetailCheck') parts.push('读到 ' + count + ' / ' + event.discovered + ' 条详情');
    if (code === 'statusDetailGap') parts.push(count + ' 条待核对');
    if (code === 'statusWebSummary') {
        parts.push('转发 ' + event.reposts + ' 条', '含配图 ' + event.illustrated + ' 条', '详情待核对 ' + event.skipped + ' 条');
    }
    if (code === 'annotationPages') parts.push('有页码 ' + count + ' / ' + total + ' 条');
    if (code === 'photoMetadata' && count) parts.push(count + ' 个相册待核对');
    if (task === 'doulist') {
        if (code === 'doulistSummary') {
            parts.push('已保存 ' + completion + ' / ' + total + ' 个豆列');
            if (event.discovered !== undefined) {
                if (total > event.discovered) parts.push('目录缺少 ' + (total - event.discovered) + ' 个豆列');
                if (event.discovered > completion) parts.push('读取或核对失败 ' + (event.discovered - completion) + ' 个豆列');
            } else if (event.skipped) parts.push('未保存 ' + event.skipped + ' 个豆列');
            parts.push('共保存 ' + event.stored + ' 个条目');
        } else if (count !== undefined) {
            if (['doulistOwned', 'doulistFollowing', 'doulistFallback'].includes(code)) {
                const label = code === 'doulistFallback' ? '接口返回 ' : '读到 ';
                parts.push(label + count + (total ? ' / ' + total : '') + ' 个豆列');
            } else {
                const label = code === 'doulistSaved' ? '已保存 ' : code === 'doulistPage' ? '累计读到 ' : '读到 ';
                parts.push(label + count + (total == null ? '' : ' / ' + total) + ' 个条目');
            }
        }
        if (event.unavailable) parts.push('其中 ' + event.unavailable + ' 个条目暂不可见');
    }
    if (code === 'mailTotal') parts.push('共 ' + total + ' 个会话');
    if (code === 'mailIncomplete') parts.push(count + ' 个会话读取失败');
    if (code === 'folderSaved') parts.push('写入 ' + event.written + ' 个数据文件', '复用 ' + event.reused + ' 个');
    if (code === 'mailBatch' || code === 'mailSaved') parts.push('保存 ' + count + ' 条消息');
    if (event.duplicates) parts.push('跳过重复 ' + event.duplicates + ' 条');
    if (mail && total && !['mailTotal', 'mailBatch'].includes(code)) parts.push('完成 ' + completion + ' / ' + total + ' 个会话');
    if (mail && messages !== undefined && (total || messages > 0)) parts.push('累计保存 ' + messages + ' 条消息');
    if (task === 'status' && completion !== undefined) {
        parts.push('本次保存 ' + completion + ' 条');
        if (code === 'taskCompleted' && event.skipped) parts.push(event.skipped + ' 条待核对');
        if (total) parts.push('主页显示 ' + total + ' 条');
        if (event.stored !== undefined) parts.push('本地共 ' + event.stored + ' 条');
    } else if (!mail && code !== 'doulistSummary' && completion !== undefined && (completion || total)) {
        parts.push('进度 ' + completion + (total ? ' / ' + total : ''));
    }
    if (code !== 'request' && requests !== undefined) parts.push(requests + ' 次请求');
    if (elapsed !== undefined) parts.push(elapsed < 1000 ? elapsed + ' ms' : (elapsed / 1000).toFixed(1) + ' 秒');
    return parts.filter(Boolean).join(' · ');
}

function renderProgress($task, name, task, running) {
    const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const total = number(task.total);
    const completion = number(task.completion);
    let title = task.done ? '已完成' : total ? completion + ' / ' + total : '已处理 ' + completion;
    let detail;
    if (name === 'doumail') {
        if (task.done) {
            title = '已完成 ' + completion + ' 个会话';
        } else if (total) {
            title = completion + ' / ' + total + ' 个会话';
        } else {
            title = running ? '统计会话中' : '未完成';
        }
        detail = total || task.done ? '已保存 ' + number(task.messages) + ' 条消息' : '已发现 ' + number(task.discovered) + ' 个会话';
    } else if (name === 'status') {
        title = (task.done ? '已完成，' : running ? '' : '未完成，') + '本次保存 ' + completion + ' 条';
        if (task.skipped) title += '，' + number(task.skipped) + ' 条待核对';
        detail = [total ? '主页显示 ' + total + ' 条' : '',
            task.stored !== undefined ? '本地共 ' + number(task.stored) + ' 条' : ''].filter(Boolean).join(' · ');
    } else if (['photo', 'doulist', 'annotation'].includes(name)) {
        const unit = {photo: ' 个相册', doulist: ' 个豆列', annotation: ' 条笔记'}[name];
        title = (task.done ? '已完成 ' : running ? '' : '未完成 ') +
            completion + (total && !task.done ? ' / ' + total : '') + unit;
        if (name === 'doulist' && !total && !task.done) title = running ? '正在核对创建和收藏的豆列' : '数量待核对';
    } else if (name === 'blacklist' && !task.done) {
        title += ' 页';
    } else if (name === 'files' || name.startsWith('migrate/')) {
        title = '已成功 ' + completion + ' 项';
        if (task.skipped) detail = '已跳过 ' + number(task.skipped) + ' 项';
    }
    const label = task.name + ' ' + title;
    const $name = $task.find('.task-name').text(label);
    if (detail) $name.append($('<div class="task-detail"></div>').text(detail));
    const progress = $task.find('.progress')[0];
    progress.setAttribute('aria-label', label + (detail ? '，' + detail : ''));
    progress.max = total || 1;
    if (task.done) progress.value = progress.max;
    else if (total || !running) progress.value = total ? completion : 0;
    // No value attribute keeps a still-unknown total indeterminate.
}


/**
 * class ServicePanel
 */
export default class ServicePanel {
    constructor(selector, service) {
        this.panel = document.querySelector(selector);
        this.service = service;

        let $panel = $(this.panel);
        this.$start = $panel.find('.service-ctrl[name="start"]');
        this.$stop = $panel.find('.service-ctrl[name="stop"]');
        this.$loading = $panel.find('.service-ctrl[name="loading"]');
        this.$logs = $panel.find('.logs');
        this.problemsOnly = this.panel.querySelector('#problems-only');
        this.copyLog = this.panel.querySelector('#copy-log');
        this.logHint = this.panel.querySelector('.log-hint');
        this.problemsOnly.onchange = () => this.renderLogs(this.job, true);
        this.copyLog.onclick = async () => {
            try {
                await navigator.clipboard.writeText(this.$logs.text());
                this.logHint.textContent = '已复制当前显示的日志。';
            } catch {
                this.logHint.textContent = '无法访问剪贴板，请选中日志后手动复制。';
            }
        };
        this.$job = $panel.find('.job');
        this.watch = new InterestWatch(service, message => {
            this.panel.querySelector('#watch-status').textContent = message;
            this.renderWatch();
        });
        this.panel.querySelector('#watch').onclick = () => this.watch.start(this.job);
        this.panel.querySelector('#refresh-recent').onclick = () => this.watch.refresh(this.job);
        this.panel.querySelector('#end-watch').onclick = () => {
            this.watch.stop();
            if (this.job?.incremental && this.job.state === 'running') {
                service.stop().catch(() => this.showError());
            }
        };
        this.$start.click(() => service.resume(this.job?.id).catch(() => this.showError()));
        this.$stop.click(() => service.stop().catch(() => this.showError()));
        chrome.storage.session.onChanged.addListener(changes => {
            if (changes.backupJob) this.renderJob(changes.backupJob.newValue);
        });
    }

    showError() {
        this.panel.querySelector('.job-message').textContent = '无法保存任务，请检查浏览器存储空间。';
    }

    renderLogs(job, reset = false) {
        const entries = diagnosticEntries(job);
        const problems = entries.filter(isDiagnosticProblem);
        const visible = this.problemsOnly.checked ? problems : entries;
        const text = visible.map(diagnosticLine).join('\n') || '当前没有异常。';
        const log = this.$logs[0];
        this.$logs.parent().toggleClass('is-hidden', !entries.length);
        this.panel.querySelector('.log-count').textContent = entries.length + ' 条记录 · ' + problems.length + ' 条异常';
        this.copyLog.disabled = !visible.length;
        if (!reset && text === log.textContent) return;
        const follow = reset || log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
        log.textContent = text;
        if (follow) log.scrollTop = log.scrollHeight;
        this.logHint.textContent = this.service.debug ? '已显示请求及分批保存详情。' : '可在「常规」中开启「输出调试信息」查看后续请求详情。';
    }

    renderWatch() {
        const refresh = this.panel.querySelector('#refresh-recent');
        refresh.classList.toggle('is-hidden', !!this.job && this.job.state !== 'completed');
        refresh.disabled = this.watch.busy;
        refresh.classList.toggle('is-loading', !!this.watch.busy);
        const canExport = !this.watch.active && !this.watch.busy && window.showSaveFilePicker && InterestWatch.eligible(this.job);
        this.panel.querySelector('#watch').classList.toggle('is-hidden', !canExport);
        this.panel.querySelector('#watch-help').classList.toggle('is-hidden', !canExport);
        this.panel.querySelector('#end-watch').classList.toggle('is-hidden', !this.watch.active);
    }

    renderJob(job) {
        if (this.watch.active && this.job?.id !== job?.id) this.watch.stop('新任务已开始，自动导出已停止。');
        const reset = this.job?.id !== job?.id;
        if (reset) this.problemsOnly.checked = false;
        this.job = job;
        this.renderWatch();
        this.renderLogs(job, reset);
        const labels = {
            queued: '准备中', running: '运行中', completed: '已完成',
            stopped: '已停止', failed: '未完成', interrupted: '已中断'
        };
        this.panel.querySelector('.service-status').textContent = labels[job?.state] || '等待任务';
        this.panel.querySelector('.job-message').textContent = job?.message || '请从「浏览备份」新建任务。';
        this.$start.addClass('is-hidden');
        this.$stop.addClass('is-hidden');
        if (Service.canResume(job)) this.$start.removeClass('is-hidden');
        if (job?.state === 'running') this.$stop.removeClass('is-hidden');
        this.$job.empty();
        for (const [index, task] of (job?.progress || []).entries()) {
            if (!task) continue;
            const $task = $(TEMPLATE_TASK);
            renderProgress($task, job.tasks[index], task, job.state === 'running');
            $task.appendTo(this.$job);
        }
    }

    static async render() {
        const service = await Service.getInstance();
        const panel = new ServicePanel('.page-tab-content[name="service"]', service);
        panel.renderJob(await service.read());
        if (location.hash === '#service') service.open().catch(() => panel.showError());
        window.addEventListener('hashchange', () => {
            if (location.hash === '#service') service.open().catch(() => panel.showError());
        });
    }
}

TabPanel.render();
GeneralPanel.render();
// Checking the account is itself a network operation, only load it on demand.
const loadAccount = () => {
    if (location.hash === '#account') AccountPanel.render();
};
window.addEventListener('hashchange', loadAccount);
loadAccount();
ServicePanel.render();
