import TaskError from '../../services/TaskError.js';
import {Migration, validID} from './outbound.js';

const URL_INTEREST = {
    movie: 'https://movie.douban.com/j/subject/{subject_id}/interest',
    music: 'https://music.douban.com/j/subject/{subject_id}/interest',
    book: 'https://book.douban.com/j/subject/{subject_id}/interest',
    game: 'https://www.douban.com/j/ilmen/thing/{subject_id}/interest',
    drama: 'https://www.douban.com/j/location/drama/{subject_id}/interest',
};

const MARKS = {mark: 'wish', doing: 'do', done: 'collect'};

export default class Interest extends Migration {
    async run() {
        await this.migrate('interest');
    }

    async publish({type, subject, status, interest}) {
        if (!validID(subject) || !Object.hasOwn(URL_INTEREST, type) || !Object.hasOwn(MARKS, status)) {
            throw new TaskError('标记的条目编号、类型或状态无效，已停止迁移。');
        }
        await this.submit(URL_INTEREST[type].replace('{subject_id}', subject), {
            foldcollect: 'F',
            rating: interest.rating?.value ?? '',
            interest: MARKS[status],
            tags: (interest.tags || []).join(' '),
            comment: (interest.comment || '') + (interest.create_time ? ' @' + interest.create_time : '')
        });
    }

    get name() {
        return '标记影音书游剧';
    }
}
