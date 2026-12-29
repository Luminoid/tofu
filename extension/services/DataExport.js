import {withoutCredentials} from '../storage.js';

// Match the table names of a single account in a database ZIP. Keep related
// rows and their IDs together, without including unrelated or internal tables.
const tablesByItem = {
    Interest: ['interest'],
    Review: ['review'],
    Status: ['status'],
    Following: ['following'],
    Follower: ['follower'],
    Blacklist: ['blacklist'],
    Note: ['note'],
    Photo: ['album', 'photo'],
    Annotation: ['annotation'],
    Doumail: ['doumailContact', 'doumail'],
    Doulist: ['doulist', 'doulistItem'],
    Board: ['board']
};
const contactTables = new Set(['following', 'follower', 'blacklist']);
const batchSize = 256;

// Each scan appends a new contact list. Use the same snapshot as the explorer
// and spreadsheet, including when a later scan was interrupted.
export async function currentContacts(db, name) {
    const snapshot = await db.table('version').get(name);
    return snapshot && db.table(name).where({version: snapshot.version});
}

export async function exportJSON(db, items) {
    const tables = items.flatMap(item => tablesByItem[item]);
    const parts = ['{'];
    let count = 0;
    await db.transaction('r', [...tables, 'version'], async () => {
        for (const [index, name] of tables.entries()) {
            if (index) parts.push(',');
            parts.push(JSON.stringify(name), ':[');
            const records = contactTables.has(name) ? await currentContacts(db, name) : db.table(name);
            // Encode batches as we read. A large account need never fit into
            // one JavaScript string or an in-memory array of decoded records.
            let batch = [];
            let rowCount = 0;
            await records?.each(row => {
                if (rowCount) batch.push(',');
                batch.push(JSON.stringify(row, withoutCredentials));
                rowCount++;
                if (rowCount % batchSize === 0) {
                    parts.push(new Blob(batch));
                    batch = [];
                }
            });
            count += rowCount;
            parts.push(...batch, ']');
        }
    });
    if (!count) return null;
    parts.push('}');
    return new Blob(parts, {type: 'application/json'});
}
