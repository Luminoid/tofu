import TaskError from '../../services/TaskError.js';
import {Migration, validID} from './outbound.js';

export default class Review extends Migration {
    async run() {
        await this.migrate('review');
    }

    async publish({subject, review}) {
        const id = subject ?? review.subject?.id;
        if (!validID(id)) throw new TaskError('评论缺少条目编号，已停止迁移。');
        const {draft, introduction} = this.prepareDraft(review, 140);
        await this.submit('https://www.douban.com/j/review/create', {
            is_rich: '1', topic_id: '', 'review[rating]': '', 'review[spoiler]': '',
            'review[donate]': '', 'review[original]': '', 'review[introduction]': introduction,
            'review[subject_id]': id, 'review[title]': review.title, 'review[text]': JSON.stringify(draft.toArray())
        });
    }

    get name() {
        return '发布评论';
    }
}
