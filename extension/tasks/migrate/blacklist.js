import {ContactMigration} from './outbound.js';

export default class Blacklist extends ContactMigration {
    async run() {
        await this.migrateContacts('blacklist', 'https://www.douban.com/j/contact/addtoblacklist');
    }

    get name() {
        return '加黑名单';
    }
}
