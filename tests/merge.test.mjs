import assert from 'node:assert/strict';
import test from 'node:test';
import {serializeInterests} from '../extension/interests.js';
import {mergeRecord} from '../extension/services/MergeRecords.js';
import {ArchiveError} from '../extension/services/FolderArchive.js';
import Interest from '../extension/tasks/interest.js';

function mark(id, time, comment = 'comment') {
    return {id, version: 11, type: 'music', subject: 123, status: 'done', interest: {
        id: String(id), status: 'done', create_time: time, comment, subject: {id: '123', title: 'Album'}
    }};
}

const combine = (a, b) => mergeRecord('interest', a, b);

test('folder-only records cannot inherit local upload eligibility from a matching job number', () => {
    const input = {...mark(10), removedBySource: true};
    const change = combine(undefined, input);
    assert.deepEqual(change, {row: {...input, version: 0}, added: true});
    assert.equal(input.version, 11);
    assert.equal(combine(change.row, input), null);
});

test('local job IDs, capture times and property order do not create false conflicts', () => {
    const post = {version: 1, id: 11, created: 1, status: {text: 'test', id: 11}};
    const other = {version: 42, id: 11, created: 5, status: {id: 11, text: 'test'}};
    assert.equal(mergeRecord('status', post, other), null);
});

test('date comparison uses the site timezone and only reliable edits to the same action', () => {
    const local = mark(10, '2023-01-01 12:00:00', 'current');
    const other = mark(10, '2024-01-01 12:00:00', 'alternate');
    assert.equal(combine(local, other).row.interest.comment, 'current');
    local.interest.update_time = '2025-01-01 08:00:00';
    for (const stamp of ['2025-01-01T00:00:00Z', '2025-01-01T01:00:00+02:00',
        '2026-02-29 00:00:00', '2026-01-01 24:00:00', 'yesterday', undefined]) {
        other.interest.update_time = stamp;
        assert.equal(combine(local, other).updated, false);
    }
    other.interest.update_time = '2025-01-01T00:00:01Z';
    const change = combine(local, other);
    assert.equal(change.updated, true);
    assert.equal(change.row.interest.comment, 'alternate');
    assert.equal(change.row.version, 0);
    assert.equal(change.row.mergeHistory[0].interest.comment, 'current');
});

test('multiple dated actions for one subject keep unique, flat history through re-merges and refresh', async () => {
    const a = mark(20, '2023-01-01 12:00:00', 'old');
    a.history = {1: {comment: 'earlier'}};
    const b = mark(21, '2024-02-14 12:00:00', 'second');
    const c = mark(22, '2025-03-18 12:00:00', 'latest');
    const ab = combine(a, b).row;
    const bc = combine(b, c).row;
    const union = combine(ab, bc).row;
    assert.equal(union.id, 22);
    assert.deepEqual(union.mergeHistory.map(row => row.id), [20, 21]);
    assert.deepEqual(union.mergeHistory[0].history, a.history);
    assert.ok(union.mergeHistory.every(row => !row.mergeHistory && !row.version));
    for (const item of [a, b, c, ab, bc, union]) assert.equal(combine(union, item), null);
    assert.deepEqual(serializeInterests([union]), serializeInterests([c]));
    const task = new Interest();
    let saved;
    task.storage = {interest: {get: async () => union, put: async row => { saved = row; }}};
    task.step = () => {};
    await task.processInterest({...c.interest, comment: 'fresh'}, 12, 'music');
    assert.deepEqual(saved.mergeHistory, union.mergeHistory);
    assert.equal(saved.history[0].comment, 'latest');
});

test('a source stub cannot replace the last known readable mark in either direction', () => {
    const full = mark(20, '2023-01-01 12:00:00', 'saved');
    const stub = mark(21, '2025-01-01 12:00:00', '');
    stub.removedBySource = true;
    stub.interest.subject = {id: '123'};
    for (const [local, folder] of [[full, stub], [stub, full]]) {
        const result = combine(local, folder).row;
        assert.equal(result.removedBySource, true);
        assert.deepEqual(result.interest, full.interest);
        assert.ok(result.mergeHistory.some(row => row.id === stub.id));
        assert.equal(combine(result, folder), null);
    }
});

test('matching primary keys cannot reparent records or conflate categories', () => {
    for (const [table, key] of [['interest', 'subject'], ['interest', 'type'], ['photo', 'album'],
        ['annotation', 'subject'], ['doulistItem', 'doulist'], ['doumail', 'contact']]) {
        assert.throws(() => mergeRecord(table, {id: 1, [key]: 42}, {id: 1, [key]: 7}), ArchiveError);
    }
});
