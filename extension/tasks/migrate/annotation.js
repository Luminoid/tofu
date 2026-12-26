import TaskError from '../../services/TaskError.js';
import {Migration, checkedJSON, checkHTTP, fetchImage, imageURL, validID} from './outbound.js';

const BASE = 'https://book.douban.com/';

export default class Annotation extends Migration {
    async run() {
        await this.migrate('annotation');
    }

    async publish({subject, annotation}) {
        if (!validID(subject)) throw new TaskError('笔记缺少条目编号，已停止迁移。');
        const {draft} = this.prepareDraft(annotation, 10, false);
        const createURL = BASE + 'annotation/write?sid=' + subject;
        const response = await this.fetch(createURL, {redirect: 'error'});
        checkHTTP(response);
        const page = this.parseHTML(await response.text(), createURL);
        const nid = page.querySelector('#review-editor-form>input[name="nid"]')?.value;
        if (!validID(nid)) throw new TaskError('无法确认笔记编号，已停止迁移。');
        const endpoint = BASE + 'j/annotation/' + nid + '/';
        const images = Object.values(draft.entities).filter(item => item.type === 'IMAGE');
        if (images.length) {
            const script = [...page.scripts].find(node => node.text.includes('upload_auth_token'));
            const token = script?.text.match(/name:\s*['"]upload_auth_token['"],\s*value:\s*['"]([^'"]+)['"]/)?.[1];
            if (!token) throw new TaskError('无法确认图片上传授权，已停止迁移。');
            for (const entity of images) {
                const image = await fetchImage(this, entity.data.src);
                const body = new FormData();
                body.append('ck', this.session.cookies.ck);
                body.append('upload_auth_token', token);
                body.append('image', image, 'image.' + image.type.split('/')[1]);
                const upload = await this.fetch(endpoint + 'upload', {method: 'POST', body, redirect: 'error'});
                const {photo} = await checkedJSON(upload, result => !!imageURL(result.photo?.url));
                const src = imageURL(photo.url);
                entity.data = {src, url: src, thumb: imageURL(photo.thumb) || src, id: photo.id, caption: entity.data.caption};
            }
        }
        await this.submit(endpoint + 'publish', {
            is_rich: '1', chapter: annotation.chapter || '', page: annotation.page || 1,
            content: JSON.stringify(draft.toArray())
        });
    }

    get name() {
        return '发布笔记';
    }
}
