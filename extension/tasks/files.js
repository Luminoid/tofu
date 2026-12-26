import Settings from '../settings.js';
import Task from '../services/Task.js';
import TaskError from '../services/TaskError.js';
import {checkedJSON, fetchImage, imageURL, isPublic, reportSkips, rows, snapshotVersion} from './migrate/outbound.js';

export const TASK_FILES_SETTINGS = {
    '同步图片.cloudName': '',
};

export default class Files extends Task {
    async extractImages() {
        // Rebuild eligibility from current records on every run. Old files
        // entries can refer to deleted posts, private albums or another cloud.
        const urls = new Set();
        const add = value => {
            if (!value) return;
            const url = imageURL(value);
            if (url) urls.add(url);
            else this.skipped++;
        };
        const db = this.storage;
        const publicAlbums = new Set();
        const version = await snapshotVersion(db, 'photo');
        for await (const row of rows(db.album)) {
            if (version && row.version === version && row.album?.privacy === 'public' && isPublic(row.album)) {
                publicAlbums.add(row.id);
                add(row.album.cover_url);
            } else this.skipped++;
        }
        for await (const row of rows(db.photo)) {
            if (row.version === version && publicAlbums.has(row.album) && isPublic(row.photo, true)) {
                add(row.photo.cover);
                add(row.photo.raw);
            } else this.skipped++;
        }
        for (const table of ['note', 'review', 'annotation', 'status']) {
            const current = await snapshotVersion(db, table);
            for await (const row of rows(db[table])) {
                const record = row[table];
                if (!current || row.version !== current || row.fromWeb || !isPublic(record)) {
                    this.skipped++;
                    continue;
                }
                if (table === 'status') {
                    for (const status of [record, record.reshared_status]) {
                        if (!status) continue;
                        if (!isPublic(status)) {
                            this.skipped++;
                            continue;
                        }
                        for (const image of status.images || []) {
                            if (!isPublic(image, true)) {
                                this.skipped++;
                                continue;
                            }
                            add(image.large?.url);
                            add(image.normal?.url);
                        }
                    }
                } else if (record.fulltext) {
                    const doc = this.parseHTML(record.fulltext, 'https://www.douban.com/');
                    for (const image of doc.querySelectorAll('img')) add(image.src);
                }
            }
        }
        return urls;
    }

    async upload(url) {
        const existing = await this.storage.files.get({url});
        if (existing?.cloudName === this.cloudName && existing.save?.public_id) {
            this.skipped++;
            this.total--;
            return;
        }

        // Download without the user's cookies. Only the image bytes and the
        // upload preset go to the selected cloud, never the source URL.
        const image = await fetchImage(this, url);
        const body = new FormData();
        body.append('file', image, 'image.' + image.type.split('/')[1]);
        body.append('upload_preset', 'douban');
        const endpoint = 'https://api.cloudinary.com/v1_1/' + this.cloudName + '/image/upload';
        const response = await this.fetch(endpoint, {
            method: 'POST', body, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'
        });
        const result = await checkedJSON(response, data =>
            typeof data.public_id === 'string' && data.public_id.trim() && data.resource_type === 'image');
        const row = {url, cloudName: this.cloudName, save: {public_id: result.public_id}};
        if (existing) row.id = existing.id;
        await this.storage.files.put(row);
        this.step();
    }

    async run() {
        const settings = await Settings.load(TASK_FILES_SETTINGS);
        const cloud = settings['同步图片.cloudName'];
        if (typeof cloud !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(cloud.trim())) {
            throw new TaskError('请在「常规」中设置有效的 Cloudinary 云名称。');
        }
        this.cloudName = cloud.trim();
        this.total = this.skipped = 0;
        if (!globalThis.confirm?.('将把备份中明确公开的图片上传到 Cloudinary 云「' + this.cloudName +
            '」。请先确认备份中的公开状态仍然有效。图片可能公开可见，也可能包含位置等内嵌信息。只发送图片文件和上传预设，不附带原网址、账号或说明。是否继续？')) {
            throw new TaskError('已取消图片上传。');
        }
        try {
            const urls = await this.extractImages();
            this.total = urls.size;
            for (const url of urls) await this.upload(url);
        } finally {
            reportSkips(this);
        }
    }

    get name() {
        return '同步图片';
    }
}
