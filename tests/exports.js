// Exercise the real dialog and selected account, intercepting only the final download.
import Storage from '/storage.js';
import FileSaver from '/vendor/FileSaver.js';
import {serializeInterests} from '/interests.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

export async function checkExports() {
    check(location.hostname === '127.0.0.1' && location.search === '?42' && sessionStorage.getItem('scheduledSnapshot'),
        'Exports require the isolated fixture account');
    const db = new Storage(42).local;
    const modal = document.querySelector('#export-modal');
    const select = selector => modal.querySelector(selector);
    const submit = select('button[name=export]');
    const {writeFile} = XLSX;
    const {saveAs} = FileSaver;
    const confirm = window.confirm;
    // Cross a JSON batch boundary, including multibyte text and nested fields.
    const notes = Array.from({length: 257}, (_, i) => ({id: 700 + i,
        note: {title: '日记 ' + i, is_private: true, images: [{width: 640}]}, cookies: {ck: 'fixture-secret'}}));
    notes[0].history = {1: {title: '旧标题', fulltext: '第一行\n第二行'}};

    function openJSON(...items) {
        document.querySelector('nav [name=export]').click();
        select('[name=format][value=json]').click();
        for (const input of modal.querySelectorAll('[name=item]')) {
            if (input.checked !== items.includes(input.value)) input.click();
        }
    }

    async function download(cancel = false) {
        check(modal.open && !submit.disabled, 'Cannot submit export');
        let file, warning;
        window.confirm = message => { warning = message; return !cancel; };
        XLSX.writeFile = (book, name) => { file = {book, name}; };
        FileSaver.saveAs = (blob, name) => { file = {blob, name}; };
        submit.click();
        const done = () => cancel ? warning && !submit.disabled : file && !modal.open;
        for (let i = 0; i < 250 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 20));
        if (cancel) {
            check(warning && !file && modal.open && select('[value=json]').checked, 'Cancelled JSON download went ahead');
            return;
        }
        check(file && !modal.open, 'Export did not finish');
        if (file.book) return file;
        check(warning?.includes('私密'), 'No privacy warning for JSON');
        check(file.name === 'tofu[42].json' && file.blob.type === 'application/json', 'Unexpected JSON download');
        const text = await file.blob.text();
        check(!/fixture-secret|fake-verification/.test(text), 'Credentials in JSON');
        return JSON.parse(text);
    }

    try {
        check(modal.open && submit.disabled && select('[name=format]:checked').value === 'xlsx',
            'Account shortcut did not open a blank Excel export');
        select('[value=Interest]').click();
        const {name, book} = await download();
        check(name === '豆伴(42).xlsx' && book.Sheets.看过.A2.v === 'Sample' && book.Sheets.看过.H2.v === 'Updated' &&
            !book.Sheets.广播, 'Spreadsheet did not export just the selected marks');

        openJSON('Interest');
        const marks = await download();
        check(Object.keys(marks).join() === 'interest' && marks.interest[0].id === 23 &&
            marks.interest[0].interest.subject.id === '41' && marks.interest[0].interest.comment === 'Updated',
            'Single-category JSON lost the original interest data');
        check(serializeInterests(marks.interest) === sessionStorage.getItem('scheduledSnapshot'),
            'Scheduled summary differs from the matching full records');

        await db.table('version').add({table: 'following', version: 2});
        await db.following.bulkAdd([{id: 601, version: 1, user: {name: 'Old'}},
            {id: 602, version: 2, user: {name: 'Current', labels: ['friend'], ck: 'fixture-secret'}}]);
        await db.note.bulkAdd(notes);
        openJSON('Interest', 'Following', 'Note');
        await download(true);
        const mixed = await download();
        check(Object.keys(mixed).sort().join() === 'following,interest,note' &&
            JSON.stringify(mixed.interest) === JSON.stringify(marks.interest) &&
            mixed.following.length === 1 && mixed.following[0].user.labels[0] === 'friend' &&
            mixed.note.length === notes.length && mixed.note.at(-1).note.title === '日记 256' &&
            mixed.note[0].note.is_private && mixed.note[0].note.images[0].width === 640 &&
            mixed.note[0].history[1].fulltext === notes[0].history[1].fulltext,
            'Mixed JSON lost fields, selections or the current contact snapshot');

        openJSON();
        check(submit.disabled, 'Can export without selecting an item');
        select('.select-all').click();
        const all = await download();
        const tables = ['interest', 'status', 'review', 'following', 'follower', 'blacklist', 'note', 'album', 'photo',
            'annotation', 'doumailContact', 'doumail', 'doulist', 'doulistItem', 'board'];
        check(Object.keys(all).length === tables.length && tables.every(key => Array.isArray(all[key])),
            'Select all missed a category or included internal data');
        check(all.doumail.length === 2 && all.doumail.every(row => row.contact === all.doumailContact[0].id),
            'Conversation data missing from full export');
    } finally {
        XLSX.writeFile = writeFile;
        FileSaver.saveAs = saveAs;
        window.confirm = confirm;
        await db.note.bulkDelete(notes.map(row => row.id));
        await db.following.bulkDelete([601, 602]);
        await db.table('version').delete('following');
        db.close();
    }
}
