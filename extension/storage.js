'use strict';
import Dexie from './vendor/dexie.js';
import * as fflate from './vendor/fflate.js';

const DB_NAME = 'tofu';
// Job IDs are positive. This reserved entry is local to the restore and must
// never be accepted from an archive or included in an export.
const RESTORE_ID = -1;
const RESTORE_MARKER = '$restore';

const SCHEMA_GLOBAL = [
    null,
    {
        account: 'userId, userSymbol',
        job: '++id, userId, userSymbol',
    },
];

const SCHEMA_LOCAL = [
    null,
    {
        status: 'id',
        following: '++id, version',
        follower: '++id, version',
        blacklist: '++id, version',
        review: 'id, type, [type+version]',
        note: 'id, version',
        interest: 'id, &subject, [type+status], [type+status+version]',
        album: 'id, version',
        photo: 'id, album, [album+version]',
        doulist: 'id, type, [type+version]',
        doulistItem: 'id, doulist, [doulist+version]',
        doumail: 'id, contact',
        doumailContact: 'id, rank',
        version: 'table, version',
    },
    {
        files: '++id, &url',
    },
    {
        annotation: 'id, subject, [subject+version]',
    },
    {
        board: 'id',
    },
];


const localTables = Object.keys(Object.assign({}, ...SCHEMA_LOCAL));
const confidential = new Set(['cookies', 'session', '_session', 'ck', 'dbcl2', 'frodotk_db']);
const conflict = '本地已有数据，无法覆盖。';
const invalid = '备份内容缺失或格式错误。';

// Older archives can include account cookies and serialized task sessions.
export function withoutCredentials(key, value) {
    return confidential.has(key) ? undefined : value;
}

export function validateRows(table, rows) {
    if (!Array.isArray(rows)) throw new Error(invalid);
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(invalid);
        if (table === 'version') {
            if (typeof row.table !== 'string' || !row.table || row.table === RESTORE_MARKER) throw new Error(invalid);
        } else {
            const id = table === 'account' ? row.userId : row.id;
            if (!Number.isSafeInteger(id) || id < 0 || (!id && (table === 'account' || table === 'job'))) {
                throw new Error(invalid);
            }
        }
    }
}

function validateAccounts(userIds) {
    if (!Array.isArray(userIds) || !userIds.length || new Set(userIds).size !== userIds.length ||
        userIds.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error(invalid);
}

export function migrationOnly(jobs, id) {
    const history = jobs.filter(job => Number(job.userId) === id);
    return history.length > 0 && history.every(job => Array.isArray(job.tasks) && job.tasks.length &&
        job.tasks.every(task => typeof task === 'string' && task.startsWith('migrate/')));
}

function readZip(buffer, allowMissing = false) {
    const entries = new Set();
    function read(filename) {
        const bytes = fflate.unzipSync(buffer, {filter: entry => {
            if (filename === 'database.json') {
                if (entries.has(entry.name)) throw new Error(invalid);
                entries.add(entry.name);
            }
            return entry.name === filename;
        }})[filename];
        if (!bytes) throw new Error(invalid);
        return JSON.parse(fflate.strFromU8(bytes), withoutCredentials);
    }
    const meta = read('database.json');
    if (meta?.global?.version !== SCHEMA_GLOBAL.length || meta?.local?.version !== SCHEMA_LOCAL.length) {
        throw new Error('数据库版本不一致');
    }
    const global = read(DB_NAME + '.json');
    validateRows('account', global?.account);
    validateRows('job', global.job);
    const registered = global.account.map(account => account.userId);
    validateAccounts(registered);
    if (!Array.isArray(meta.local.files)) throw new Error(invalid);
    const missing = new Set();
    const empty = new Set();
    const registeredNames = new Set(registered.map(id => `tofu[${id}].json`));
    for (const entry of entries) {
        const match = entry.match(/^tofu\[(\d+)\]\.json$/);
        if (!match || registeredNames.has(entry)) continue;
        // Legacy exports could contain an unregistered account database.
        // Never report a full recovery if it contains unidentified records.
        const orphan = read(entry);
        if (Object.values(orphan).every(rows => Array.isArray(rows) && !rows.length)) continue;
        if (!allowMissing) throw new Error(invalid);
        missing.add(Number(match[1]));
    }
    for (const id of registered) {
        const name = `tofu[${id}]`;
        if (entries.has(name + '.json')) continue;
        // Earlier migrations could register the destination without ever
        // creating its database. Preserve that profile and its entire history.
        if (!meta.local.files.includes(name) && migrationOnly(global.job, id)) {
            empty.add(id);
        } else if (allowMissing) {
            missing.add(id);
        } else {
            throw new Error(invalid);
        }
    }
    global.account = global.account.filter(row => !missing.has(row.userId));
    const ids = global.account.map(account => account.userId);
    const owners = new Set(ids);
    global.job = global.job.filter(row => owners.has(Number(row.userId)));
    // Only expand one legacy account file at a time.
    let lastId, local;
    function accountData(id) {
        if (id !== lastId) {
            local = empty.has(id) ? Object.fromEntries(localTables.map(name => [name, []])) : read(`tofu[${id}].json`);
            for (const table of localTables) validateRows(table, local?.[table]);
            lastId = id;
        }
        return local;
    }
    async function* batches(id, table) {
        const rows = (id === null ? global : accountData(id))[table];
        for (let start = 0; start < rows.length; start += 500) yield rows.slice(start, start + 500);
    }
    return {ids, global, accountData, batches, missing};
}

export function inspectBackupZip(zipBuffer) {
    const {ids, global, accountData} = readZip(zipBuffer);
    let records = global.account.length + global.job.length;
    for (const id of ids) {
        const local = accountData(id);
        for (const table of localTables) records += local[table].length;
    }
    return {accounts: ids.length, records};
}

async function hasRows(db) {
    for (const table of db.tables) {
        if (await table.count()) return true;
    }
    return false;
}

async function existingLocalDatabases() {
    const names = indexedDB.databases ? (await indexedDB.databases()).map(db => db.name) : await Dexie.getDatabaseNames();
    return new Set(names.filter(name => /^tofu\[\d+\]$/.test(name)));
}

async function checkEmpty(name) {
    const db = new Dexie(name);
    try {
        await db.open();
        if (await hasRows(db)) throw new Error(conflict);
    } finally {
        db.close();
    }
}

// Called under the library lock. A process exit can leave committed batches
// without their global account row. Only clear a database that was empty when
// this specific restore claimed it, never an arbitrary unlisted database.
async function recover(global) {
    if (!global.isOpen()) await global.open();
    const journal = await global.job.get(RESTORE_ID);
    const accounts = new Set(await global.account.toCollection().primaryKeys());
    if (journal) {
        validateAccounts(journal.userIds);
        if (!journal.token || journal.kind !== RESTORE_MARKER) throw new Error(invalid);
        const existing = await existingLocalDatabases();
        for (const id of journal.userIds) {
            const db = new Dexie(`tofu[${id}]`);
            if (!existing.has(db.name)) continue;
            try {
                await db.open();
                await db.transaction('rw', db.tables, async () => {
                    const versions = db.table('version');
                    const marker = await versions.get(RESTORE_MARKER);
                    if (marker?.token !== journal.token) return;
                    if (accounts.has(id)) {
                        // Publication committed before the interruption.
                        await versions.delete(RESTORE_MARKER);
                    } else {
                        for (const table of db.tables) await table.clear();
                    }
                });
            } finally {
                db.close();
            }
        }
        await global.job.delete(RESTORE_ID);
    }
    // Older account deletions left job rows that blocked empty-library
    // recovery. Read distinct index keys, not every historical task.
    const owners = await global.job.orderBy('userId').uniqueKeys();
    const orphaned = owners.filter(id => !accounts.has(Number(id)));
    if (orphaned.length) await global.job.where('userId').anyOf(orphaned).delete();
}

/**
 * Class Storage
 */
export default class Storage {
    static isDumping = false;
    static isRestoring = false;

    constructor(userId = null) {
        this.userId = userId;
    }

    static async recoverInterruptedRestore() {
        const {global} = new Storage();
        try {
            await recover(global);
        } finally {
            global.close();
        }
    }

    get global() {
        if (!this._global) {
            let db = this._global = new Dexie(DB_NAME);
            for (let i = 1; i < SCHEMA_GLOBAL.length; i ++) {
                db.version(i).stores(SCHEMA_GLOBAL[i]);
            }
        }
        return this._global;
    }

    get local() {
        if (!this._local) {
            if (!this.userId) {
                throw new Error('No local storage');
            }
            this._local = this.getLocalDb(this.userId);
        }
        return this._local;
    }

    getLocalDb(userId) {
        let db = new Dexie(`${DB_NAME}[${userId}]`);
        for (let i = 1; i < SCHEMA_LOCAL.length; i ++) {
            db.version(i).stores(SCHEMA_LOCAL[i]);
        }
        return db;
    }

    async drop(userId) {
        const id = Number(userId);
        validateAccounts([id]);
        await recover(this.global);
        if (!await this.global.account.get(id)) return false;
        const localDbName = `${DB_NAME}[${id}]`;
        if (await Dexie.exists(localDbName)) {
            try {
                await Dexie.delete(localDbName);
            } catch (e) {
                return false;
            }
        }
        return this.global.transaction('rw', this.global.tables, async () => {
            await this.global.job.where('userId').anyOf([id, String(id)]).delete();
            await this.global.account.delete(id);
            return true;
        });
    }

    async dump(onProgress = () => {}) {
        if (this.constructor.isRestoring) {
            throw '正在恢复数据库';
        }
        if (this.constructor.isDumping) {
            throw '正在备份数据库';
        }
        this.constructor.isDumping = true;

        try {
            await recover(this.global);
            const global = {
                account: await this.global.account.toArray(),
                job: await this.global.job.toArray()
            };
            const ids = global.account.map(account => account.userId);
            validateAccounts(ids);
            validateRows('job', global.job);
            const existing = await existingLocalDatabases();
            const registered = new Set(ids.map(id => `tofu[${id}]`));
            for (const name of existing) {
                if (!registered.has(name)) await checkEmpty(name);
            }
            const encode = rows => fflate.strToU8(JSON.stringify(rows, withoutCredentials));
            const backupData = {'tofu.json': encode(global)};
            const dbFiles = [];
            onProgress(1 / (ids.length + 1));
            for (const id of ids) {
                const db = this.getLocalDb(id);
                if (!existing.has(db.name) && !migrationOnly(global.job, id)) throw new Error(invalid);
                try {
                    // A newly-created migration destination never had data.
                    // Do not open a missing DB just to manufacture a backup.
                    if (existing.has(db.name)) await db.open();
                    const data = {};
                    for (const table of localTables) {
                        data[table] = existing.has(db.name) ? await db.table(table).toArray() : [];
                        validateRows(table, data[table]);
                    }
                    dbFiles.push(db.name);
                    backupData[db.name + '.json'] = encode(data);
                } finally {
                    db.close();
                }
                onProgress((dbFiles.length + 1) / (ids.length + 1));
            }
            backupData['database.json'] = fflate.strToU8(JSON.stringify({
                'global': { 'version': SCHEMA_GLOBAL.length },
                'local': {
                    'version': SCHEMA_LOCAL.length,
                    'files': dbFiles
                }
            }));

            // Manifest V3 forbids the blob workers used by async fflate.
            return fflate.zipSync(backupData);
        } finally {
            this.global.close();
            this.constructor.isDumping = false;
        }
    }

    async restoreSnapshot(userIds, batches) {
        validateAccounts(userIds);
        const global = {};
        for (const table of ['account', 'job']) {
            global[table] = [];
            for await (const rows of batches(null, table)) {
                validateRows(table, rows);
                for (const row of rows) {
                    global[table].push(JSON.parse(JSON.stringify(row, withoutCredentials)));
                }
            }
        }
        const ids = global.account.map(row => row.userId);
        validateAccounts(ids);
        const requested = new Set(userIds);
        if (ids.length !== requested.size || ids.some(id => !requested.has(id))) throw new Error(invalid);
        global.job = global.job.filter(row => requested.has(Number(row.userId)));
        await this.importAccounts(global, batches, true);
    }

    async restoreBackupZip(zipBuffer) {
        const {ids, batches} = readZip(zipBuffer);
        await this.restoreSnapshot(ids, batches);
    }

    // IndexedDB transactions cannot span separate databases. Stage the
    // per-account tables under the runner lock, then publish all accounts
    // and their original job IDs together in the global database.
    async importAccounts(global, batches, strict) {
        if (this.constructor.isDumping || this.constructor.isRestoring) throw new Error('数据库正在使用中。');
        this.constructor.isRestoring = true;
        let journal;
        try {
            await this.global.open();
            await recover(this.global);
            if (strict) {
                if (await hasRows(this.global)) throw new Error(conflict);
                for (const name of await existingLocalDatabases()) await checkEmpty(name);
            }
            const token = crypto.randomUUID();
            const userIds = global.account.map(account => account.userId);
            await this.global.job.add({id: RESTORE_ID, kind: RESTORE_MARKER, token, userIds});
            journal = true;
            let highestVersion = 0;
            for (const {userId} of global.account) {
                const db = this.getLocalDb(userId);
                try {
                    await db.open();
                    await db.transaction('rw', db.tables, async () => {
                        if (await hasRows(db)) throw new Error(conflict);
                        await db.table('version').add({table: RESTORE_MARKER, token});
                    });
                    for (const table of db.tables) {
                        for await (const rows of batches(userId, table.name)) {
                            validateRows(table.name, rows);
                            for (const row of rows) {
                                if (Number.isSafeInteger(row.version)) highestVersion = Math.max(highestVersion, row.version);
                            }
                            await table.bulkAdd(rows);
                        }
                    }
                } finally {
                    db.close();
                }
            }

            await this.global.transaction('rw', this.global.tables, async () => {
                if (strict && (await this.global.account.count() || await this.global.job.count() !== 1)) throw new Error(conflict);
                await this.global.account.bulkAdd(global.account);
                if (global.job.length) await this.global.job.bulkAdd(global.job);
                // Old ZIP restores discarded job rows. Advance the auto-key
                // past any historical version without inventing a job.
                const last = await this.global.job.orderBy('id').last();
                if (highestVersion > (last?.id || 0)) {
                    await this.global.job.add({id: highestVersion});
                    await this.global.job.delete(highestVersion);
                }
            });
        } finally {
            try {
                if (journal) await recover(this.global);
            } finally {
                this.global.close();
                this.constructor.isRestoring = false;
            }
        }
    }

    async restore(zipBuffer, onProgress = () => {}) {
        const {ids, global, batches, missing} = readZip(zipBuffer, true);
        const successes = [], failures = [];
        const entry = id => ({database: `tofu[${id}]`, filename: `tofu[${id}].json`});
        for (const id of missing) failures.push({...entry(id), error: '数据库文件或账号资料缺失'});
        if (!ids.length) return {successes, failures};
        await this.global.open();
        let empty, users, jobIds;
        try {
            await recover(this.global);
            empty = !await hasRows(this.global);
            users = new Set(await this.global.account.toCollection().primaryKeys());
            jobIds = new Set(await this.global.job.toCollection().primaryKeys());
        } finally {
            this.global.close();
        }
        if (empty) {
            await this.restoreSnapshot(ids, batches);
            onProgress(1);
            return {successes: ids.map(entry), failures};
        }
        // Manual import can add missing accounts alongside existing ones.
        // Per-account local tables are isolated, but the job keyspace is shared.
        for (const account of global.account) {
            const id = account.userId;
            if (users.has(id)) {
                failures.push({...entry(id), error: '数据库已存在'});
            } else {
                const job = global.job.filter(row => Number(row.userId) === id && !jobIds.has(row.id));
                try {
                    await this.importAccounts({account: [account], job}, batches, false);
                    successes.push(entry(id));
                } catch {
                    failures.push({...entry(id), error: '导入失败，请检查备份文件及本地数据。'});
                }
            }
            onProgress((successes.length + failures.length) / (ids.length + missing.size));
        }
        return {successes, failures};
    }
}
