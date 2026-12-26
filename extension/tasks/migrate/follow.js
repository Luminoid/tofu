import {ContactMigration} from './outbound.js';

export default class Follow extends ContactMigration {
    async run() {
        await this.migrateContacts('following', 'https://www.douban.com/j/contact/addcontact');
    }

    get name() {
        return '加关注';
    }
}
