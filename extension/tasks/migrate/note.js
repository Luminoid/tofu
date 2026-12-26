import {Migration} from './outbound.js';

export default class Note extends Migration {
    async run() {
        await this.migrate('note');
    }

    async publish({note}) {
        const {draft, introduction} = this.prepareDraft(note);
        await this.submit('https://www.douban.com/j/note/publish', {
            is_rich: '1', note_id: '', note_privacy: 'X', action: 'new',
            introduction, note_title: note.title, note_text: JSON.stringify(draft.toArray())
        });
    }

    get name() {
        return '发布日记';
    }
}
