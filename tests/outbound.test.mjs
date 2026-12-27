import assert from 'node:assert/strict';
import test from 'node:test';
import Files from '../extension/tasks/files.js';
import Annotation from '../extension/tasks/migrate/annotation.js';
import Blacklist from '../extension/tasks/migrate/blacklist.js';
import Follow from '../extension/tasks/migrate/follow.js';
import Interest from '../extension/tasks/migrate/interest.js';
import Note from '../extension/tasks/migrate/note.js';
import Review from '../extension/tasks/migrate/review.js';
import TaskError from '../extension/services/TaskError.js';
import {mergeRecord} from '../extension/services/MergeRecords.js';

function collection(data) {
    return {
        count: async () => data.length,
        toArray: async () => data.slice(),
        toCollection: () => collection(data),
        clone: () => collection(data),
        offset: start => collection(data.slice(start)),
        limit: end => collection(data.slice(0, end)),
        where: query => query === ':id'
            ? {above: id => collection(data.filter(row => row.id > id))}
            : collection(data.filter(row => row.version === query.version))
    };
}

function runFixture(Type, data, request, version = 2) {
    const events = [];
    const files = data.files || [];
    const storage = {
        table(name) {
            assert.equal(name, 'version');
            return {get: async () => version ? {version} : undefined};
        },
        files: {
            get: async ({url}) => files.find(row => row.url === url),
            put: async row => {
                const index = files.findIndex(file => file.url === row.url);
                if (index === -1) files.push(row);
                else files[index] = row;
            }
        }
    };
    for (const table of ['following', 'blacklist', 'album', 'photo', 'note', 'annotation', 'review', 'status', 'interest']) {
        storage[table] = collection(data[table] || []);
    }
    const task = new Type();
    const logger = {event: (code, context) => events.push({code, ...context})};
    task.init(request, logger, 3, {cookies: {ck: 'fake-check'}}, storage, {uid: 'private-owner'}, false);
    return {task, events, files};
}

const mark = (id, detail, version = 2) => ({
    id, version, subject: id, type: 'movie', status: 'done',
    interest: {comment: 'private', tags: ['private'], rating: {value: 2}, ...detail}
});

test('only public current and newer incremental marks migrate, with privacy-safe skips', async () => {
    const interest = [
        mark(1, {is_private: true}), mark(2, {}), mark(3, {is_private: false, privacy: 'friends'}),
        mark(4, {is_private: false}, 1), {...mark(5, {is_private: false}), removedBySource: true},
        mark(6, {is_private: false, comment: 'Example', tags: []}),
        mark(7, {is_private: false, comment: 'Example', tags: []}, 3)
    ];
    const sent = [];
    const {task, events} = runFixture(Interest, {interest}, async (url, init) => {
        assert.equal(init.redirect, 'error');
        assert.equal(init.method, 'POST');
        assert.equal(init.body.get('comment'), 'Example');
        assert.doesNotMatch(init.body.toString(), /private/);
        sent.push(url);
        return Response.json({r: 0});
    });
    await task.run();
    assert.deepEqual(sent, [6, 7].map(id => 'https://movie.douban.com/j/subject/' + id + '/interest'));
    assert.equal(task.completion, 2);
    assert.equal(task.total, 2);
    assert.deepEqual(events, [{code: 'outboundSkipped', count: 5}]);
});

test('migration rejects HTTP errors, negative and ambiguous responses without logging server details', async () => {
    for (const response of [
        Response.json({r: 0}, {status: 400}), Response.json({error: 'private', r: 0}),
        Response.json({result: false}), Response.json({r: 1}), Response.json({}),
        new Response('<html>private</html>')
    ]) {
        const {task} = runFixture(Interest, {interest: [mark(1, {is_private: false})]}, async () => response);
        await assert.rejects(task.run(), error => {
            assert(error instanceof TaskError);
            assert.equal(TaskError.diagnostic(error).status, response.status);
            assert.doesNotMatch(error.message, /private/);
            return true;
        });
        assert.equal(task.completion, 0);
    }
});

test('private or unknown content never enters rich-text conversion or publishing', async () => {
    for (const [Type, name] of [[Annotation, 'annotation'], [Review, 'review'], [Note, 'note']]) {
        const records = [{is_private: true}, {privacy: 'contacts'}, {}, {is_public: true, visibility: 'private'}];
        const data = {[name]: records.map((item, i) => ({id: i + 1, version: 2, [name]: item}))};
        const {task} = runFixture(Type, data, () => assert.fail('Published private material'));
        task.parseHTML = () => assert.fail('Converted private material');
        await task.run();
        assert.equal(task.completion, 0);
        assert.equal(task.skipped, records.length);
    }
});

test('annotation migration validates each upload and only publishes when the image is confirmed', async () => {
    for (const accepted of [true, false]) {
        const annotation = [{id: 1, version: 2, subject: 23, annotation: {is_private: false}}];
        const requests = [];
        const {task} = runFixture(Annotation, {annotation}, async (url, init) => {
            requests.push(url);
            assert.equal(init.redirect, 'error');
            if (url.endsWith('write?sid=23')) return new Response('form');
            if (url === cdn + 'photo.jpg') {
                assert.equal(init.credentials, 'omit');
                return jpeg();
            }
            if (url.endsWith('/upload')) {
                assert.equal(init.body.get('upload_auth_token'), 'fake');
                assert.equal(init.body.get('image').name, 'image.jpeg');
                return Response.json(accepted ? {photo: {url: cdn + 'saved.jpg?ck=private'}} : {err: 'private'});
            }
            assert(url.endsWith('/publish'));
            assert.match(init.body.get('content'), /saved\.jpg/);
            assert.doesNotMatch(init.body.get('content'), /private|fake|photo\.jpg/);
            return Response.json({r: 0});
        });
        task.parseHTML = () => ({
            querySelector: () => ({value: '41'}),
            scripts: [{text: "name: 'upload_auth_token', value: 'fake'"}]
        });
        const entities = [{type: 'IMAGE', data: {src: cdn + 'photo.jpg?token=private'}}];
        task.prepareDraft = () => ({draft: {entities, toArray: () => entities}});
        if (accepted) await task.run();
        else await assert.rejects(task.run(), TaskError);
        assert.equal(task.completion, accepted ? 1 : 0);
        assert.equal(requests.length, accepted ? 4 : 3);
    }
});

test('contact actions use one current snapshot and stop at the first rejected write', async () => {
    for (const [Type, table] of [[Follow, 'following'], [Blacklist, 'blacklist']]) {
        const records = [{version: 1, user: {uid: 'former'}},
            ...Array.from({length: 101}, (_, i) => ({version: 2, user: {id: i + 1}})),
            {version: 2, user: {id: 2}}, {version: 3, user: {uid: 'unfinished'}}];
        const seen = [];
        const {task} = runFixture(Type, {[table]: records}, async (url, init) => {
            seen.push(Number(init.body.get('people')));
            return Response.json({result: true});
        });
        await task.run();
        assert.deepEqual(seen, Array.from({length: 101}, (_, i) => i + 1));
        assert.equal(task.skipped, 1);
        const missing = runFixture(Type, {[table]: records}, () => assert.fail(), null);
        await missing.task.run();
        assert.equal(missing.task.completion, 0);

        let calls = 0;
        const rejected = runFixture(Type, {[table]: records}, async () => {
            calls++;
            return Response.json({result: false});
        });
        await assert.rejects(rejected.task.run(), TaskError);
        assert.equal(calls, 1);
        assert.equal(rejected.task.completion, 0);
    }
});

function configure(t, cloudName, consent) {
    globalThis.chrome = {storage: {sync: {get: (keys, done) => done({'同步图片.cloudName': cloudName})}}};
    globalThis.confirm = consent;
    t.after(() => {
        delete globalThis.chrome;
        delete globalThis.confirm;
    });
}

test('upload requires a valid destination and fresh consent before any requests', async t => {
    const {task} = runFixture(Files, {}, () => assert.fail('Unexpected request'));
    for (const name of ['', '../another', 'wrong?token=fake', 'a/b']) {
        configure(t, name, () => assert.fail('Unexpected consent'));
        await assert.rejects(task.run(), /云名称/);
    }
    configure(t, 'sample-cloud', message => {
        assert.match(message, /sample-cloud/);
        assert.match(message, /公开/);
        return false;
    });
    await assert.rejects(task.run(), /取消/);
});

const cdn = 'https://img.example.doubanio.com/';
const album = {id: 1, version: 2, album: {privacy: 'public', title: 'private-title', cover_url: cdn + 'photo.jpg?ck=private'}};
const jpeg = () => new Response('synthetic', {headers: {'content-type': 'image/jpeg'}});

test('a public local mark with a private folder copy stays local until a fresh backup', async () => {
    const shared = {subject: {id: '1', title: 'Synthetic'}, comment: 'keep local'};
    const local = mark(1, {...shared, is_private: false});
    const folder = mark(1, {...shared, is_private: true});
    const merged = mergeRecord('interest', local, folder).row;
    assert.equal(merged.interest.comment, shared.comment);
    assert.equal(merged.mergeHistory[0].interest.is_private, true);
    assert.equal(local.version, 2);
    // Pre-release builds retained the old local version even on conflicts.
    const earlier = {...merged, version: 2};
    for (const [row, verified] of [[merged, 2], [earlier, undefined], [earlier, 1]]) {
        const {task} = runFixture(Interest, {interest: [row]}, () => assert.fail('Sent a disputed mark'));
        task.storage.table = () => ({get: async () => ({version: 2, verifiedMergeVersion: verified})});
        await task.run();
        assert.equal(task.skipped, 1);
    }
    const refreshed = {...merged, version: 3};
    const {task} = runFixture(Interest, {interest: [refreshed]}, async () => Response.json({r: 0}));
    task.storage.table = () => ({get: async () => ({version: 3, verifiedMergeVersion: 3})});
    await task.run();
    assert.equal(task.completion, 1);
});

test('unconfirmed merged text, album covers, photos and status images cannot be sent', async () => {
    const conflict = (name, local) => mergeRecord(name, local, {
        ...local, [name]: {...local[name], privacy: 'private'}
    }).row;
    const data = {
        album: [conflict('album', album), {id: 2, version: 2, album: {privacy: 'public'}}],
        photo: [conflict('photo', {id: 9, version: 2, album: 2, photo: {raw: cdn + 'private.jpg'}})],
        status: [conflict('status', {id: 5, version: 2,
            status: {is_private: false, images: [{large: {url: cdn + 'private.jpg'}}]}})]
    };
    for (const name of ['note', 'annotation', 'review']) {
        data[name] = [conflict(name, {id: 3, version: 2, [name]: {is_public: true, fulltext: 'keep local'}})];
    }
    for (const Type of [Files, Note, Review, Annotation]) {
        const {task} = runFixture(Type, data, () => assert.fail('Unexpected network access'));
        task.storage.table = () => ({get: async () => ({version: 2, verifiedMergeVersion: 2})});
        task.parseHTML = () => assert.fail('Converted unverified content');
        if (Type === Files) assert.equal((await task.extractImages()).size, 0);
        else {
            await task.run();
            assert.equal(task.skipped, 1);
        }
    }
});

test('a pending version cannot authorize a write from the previous public snapshot', async t => {
    configure(t, 'sample-cloud', () => true);
    const data = {
        album: [album],
        interest: [mark(1, {is_private: false})],
        following: [{version: 2, user: {id: 1}}]
    };
    for (const Type of [Files, Interest, Follow]) {
        const {task} = runFixture(Type, data, () => assert.fail('Used stale privacy flags'));
        task.storage.table = () => ({get: async () => ({version: 2, pending: true})});
        await task.run();
        assert.equal(task.skipped, 1);
        assert.equal(task.completion, 0);
    }
});

test('image uploads use only fresh public records, sanitized CDN reads and consented binary writes', async t => {
    let confirmations = 0;
    configure(t, 'sample-cloud', () => { confirmations++; return true; });
    const data = {
        album: [
            album,
            {id: 2, version: 2, album: {privacy: 'private', cover_url: cdn + 'private.jpg'}},
            {id: 3, version: 2, album: {cover_url: cdn + 'unknown.jpg'}}
        ],
        photo: [
            {id: 1, version: 2, album: 1, photo: {raw: cdn + 'photo.jpg#private'}},
            {id: 2, version: 2, album: 2, photo: {raw: cdn + 'private.jpg'}},
            {id: 3, version: 2, album: 1, photo: {raw: cdn + 'hidden.jpg', is_private: true}},
            {id: 4, version: 1, album: 1, photo: {raw: cdn + 'deleted.jpg'}},
            {id: 5, version: 2, album: 1, photo: {raw: 'https://img.doubanio.com.invalid/x', cover: 'https://key@img.doubanio.com/x'}}
        ],
        status: [
            {id: 1, version: 2, status: {is_private: false, images: [{large: {url: cdn + 'post.jpg'}}],
                reshared_status: {images: [{large: {url: cdn + 'unknown.jpg'}}]}}},
            {id: 2, version: 2, status: {is_private: true, images: [{large: {url: cdn + 'private.jpg'}}]}}
        ],
        files: [{url: cdn + 'old-pending.jpg', meta: {caption: 'private'}}]
    };
    const reads = [];
    let writes = 0;
    const {task, files, events} = runFixture(Files, data, async (url, init) => {
        assert(confirmations > 0);
        assert.equal(init.credentials, 'omit');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.equal(init.redirect, 'error');
        if (init.method !== 'POST') {
            reads.push(url);
            return jpeg();
        }
        writes++;
        assert.equal(url, 'https://api.cloudinary.com/v1_1/sample-cloud/image/upload');
        assert.deepEqual([...init.body.keys()], ['file', 'upload_preset']);
        assert.equal(init.body.get('file').name, 'image.jpeg');
        assert.equal(await init.body.get('file').text(), 'synthetic');
        return Response.json({public_id: 'sample', resource_type: 'image'});
    });
    await task.run();
    assert.equal(task.completion, 2);
    assert.deepEqual(reads, [cdn + 'photo.jpg', cdn + 'post.jpg']);
    assert.equal(files.length, 3);
    assert.doesNotMatch(JSON.stringify(events), /private|https|sample/);
    const second = runFixture(Files, data, () => assert.fail('Replayed an uploaded image'));
    await second.task.run();
    assert.equal(confirmations, 2);
    assert.equal(writes, 2);
    assert.equal(second.task.completion, 0);
});

test('invalid image responses and failed uploads never mark the file saved', async t => {
    configure(t, 'sample-cloud', () => true);
    for (const response of [
        Response.json({error: {message: 'private'}}, {status: 400}),
        Response.json({error: 'private'}), Response.json({}), Response.json({public_id: 'incomplete'})
    ]) {
        const {task, files} = runFixture(Files, {album: [album]}, async (url, init) =>
            init.method === 'POST' ? response : jpeg());
        await assert.rejects(task.run(), TaskError);
        assert.equal(files.length, 0);
        assert.equal(task.completion, 0);
    }
    const invalid = runFixture(Files, {album: [album]}, async (url, init) => {
        assert.notEqual(init.method, 'POST');
        return new Response('<html>private</html>');
    });
    await assert.rejects(invalid.task.run(), TaskError);
    assert.equal(invalid.files.length, 0);
});
