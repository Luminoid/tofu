import {ArchiveError} from './FolderArchive.js';
import {removedSubject} from '../interests.js';

// Local job numbers and file modification times cannot order records from
// different browsers. Only compare explicit edits, or two dated mark actions.
function timestamp(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?$/.exec(value);
    if (!match || Number(match[2].slice(0, 2)) > 23) return null;
    const midnight = new Date(match[1] + 'T00:00:00Z');
    if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== match[1]) return null;
    const ms = Date.parse(match[1] + 'T' + match[2] + (match[3] || '+08:00'));
    return Number.isFinite(ms) ? ms : null;
}

function newer(table, local, incoming) {
    const a = local[table], b = incoming[table];
    const edit = value => timestamp(value?.update_time ?? value?.updated_at);
    let first = edit(a), second = edit(b);
    if (table === 'interest' && first === null && second === null && local.id !== incoming.id) {
        first = timestamp(a?.create_time);
        second = timestamp(b?.create_time);
    }
    return first !== null && second !== null && second > first;
}

function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    // Structured clones may carry undefined fields absent from the JSON copy.
    const present = value => Object.keys(value).filter(key => value[key] !== undefined);
    const keys = present(a);
    return keys.length === present(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

// Import as historical until a normal source fetch confirms the record.
// In particular, a foreign job ID must never grant permission to upload it.
function historical(row) {
    const result = {...row};
    if (Object.hasOwn(result, 'version')) result.version = 0;
    return result;
}

function snapshot(row) {
    // "created" on broadcasts and board messages is the local fetch time.
    const {mergeHistory, version, created, ...values} = row;
    return values;
}

export function mergeRecord(table, local, incoming) {
    if (!local) return {row: historical(incoming), added: true};
    const identity = {
        interest: ['type', 'subject'], annotation: ['subject'], photo: ['album'],
        doulistItem: ['doulist'], doumail: ['contact']
    };
    for (const field of identity[table] || []) {
        if (typeof local[field] !== 'object' && local[field] != null &&
            incoming[field] != null && String(local[field]) !== String(incoming[field])) {
            throw new ArchiveError();
        }
    }
    const a = snapshot(local), b = snapshot(incoming);
    const conflict = !equal(a, b);
    // An ID-only stub can have a newer timestamp than the last readable
    // copy. Keep the actual title, personal fields and links accessible.
    const stub = row => table === 'interest' && removedSubject(row.interest, row.subject) &&
        (!row.interest.subject?.title || String(row.interest.subject.title) === String(row.subject));
    const localStub = stub(local), folderStub = stub(incoming);
    const takeFolder = conflict && (localStub !== folderStub ? localStub : newer(table, local, incoming));
    const winner = takeFolder ? incoming : local;
    // Choosing what to display does not confirm permission to publish it.
    // Even a local winner can have a private counterpart in the folder.
    const row = conflict ? historical(winner) : {...local};
    // A historical backup is not evidence that a removed subject returned.
    // A subsequent live fetch with a readable subject can clear this flag.
    if (table === 'interest' && (local.removedBySource || incoming.removedBySource || localStub || folderStub)) {
        row.removedBySource = true;
    }
    // Flatten merge history, preserving any source-native field history
    // inside each snapshot. Repeated merges must not grow nested copies.
    const history = [];
    const selected = snapshot(row);
    function remember(record) {
        const prior = snapshot(record);
        if (!equal(prior, selected) && !history.some(item => equal(item, prior))) history.push(prior);
    }
    for (const prior of local.mergeHistory || []) remember(prior);
    for (const prior of incoming.mergeHistory || []) remember(prior);
    if (conflict) {
        remember(takeFolder ? local : incoming);
        if (row.removedBySource !== winner.removedBySource) remember(winner);
    }
    if (history.length) row.mergeHistory = history;
    else delete row.mergeHistory;
    if (equal(local, row)) return null;
    return {row, conflict, updated: takeFolder || row.removedBySource !== local.removedBySource};
}
