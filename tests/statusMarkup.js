// Synthetic desktop timelines. All links and identities are fixtures.
import Task from '/services/Task.js';
import {readStatusPage} from '/tasks/statusPage.js';

function check(ok, message) {
    if (!ok) throw new Error(message);
}

const user = {id: '42', uid: 'demo', name: 'Demo'};
const cdn = 'https://img.doubanio.com/view/status/';
const time = '2025-02-03 16:20:00';
const action = id => '<div class="actions"><a class="lnk-time" href="/people/demo/status/' + id +
    '/?ck=private-query" title="' + time + '">昨天</a></div>';
const item = (id, body) => '<div class="status-item" data-sid="' + id + '">' + body + '</div>';
const read = html => readStatusPage(Task.parseHTML('<div class="stream-items">' + html + '</div>',
    'https://www.douban.com/people/demo/statuses'), user, 1);

export async function checkStatusMarkup() {
    const original = '<div class="status-real-wrapper" data-sid="45">' + item(45,
        '<a class="user-name" href="/people/other/">Source</a><p class="status-content">Quoted</p>' +
        '<span class="time">2019-01-01 10:00:00</span><img data-src="' + cdn + 'l/public/q.jpg">') + '</div>';
    const repost = '<div class="status-reshared-wrapper">' + item(50, action(50)) + original + '</div>';
    const wrapped = '<div class="status-reshared-wrapper" data-sid="51">' + original + action(51) + '</div>';
    const quote = read(repost + wrapped + item(52, item(45, '<p>Quoted</p>') + action(52)));
    check(!quote.invalid && !quote.repair.length && quote.rows.map(row => row.id).join() === '50,51,52',
        'Counted an embedded original or lost a captionless repost');
    for (const {status} of quote.rows) {
        check(status.create_time === time && !status.images.length && status.reshared_status.id === '45' &&
            status.reshared_status.text === 'Quoted', 'Blended metadata from an embedded status');
    }
    check(quote.rows[0].status.reshared_status.images[0].large.url === cdn + 'l/public/q.jpg' &&
        quote.rows[0].status.reshared_status.author.name === 'Source', 'Missing original photo or attribution');
    const siblings = read('<div class="status-reshared-wrapper">' + item(53, action(53)) + '</div>' + original);
    check(siblings.rows.length === 1 && siblings.rows[0].status.reshared_status.id === '45' && !siblings.invalid,
        'An adjacent quoted status became an independent timeline entry');

    const cover = '<img src="' + cdn + 'small/public/cover.jpg">';
    const card = '<div class="card"><span class="time">2010-03-12 12:11:10</span>' +
        '<div class="title"><a href="https://site.douban.com/123/">Card</a></div>' + cover + '</div>';
    const plain = '<div class="status-content">Activity</div>';
    const cards = read(item(20, card + action(20)) + item(21, plain + cover + action(21)) +
        item(22, card) + item(23, '<div class="actions"><a title="2010-01-01 00:00:00" href="/people/demo/status/99/">Other</a></div>' +
            plain + action(23)));
    check(cards.rows.every(row => !row.status.images.length) && cards.rows[0].status.card.image.normal.url.endsWith('/cover.jpg'),
        'Recommendation thumbnail incorrectly counted as a photo');
    check(cards.rows[0].status.create_time === time && cards.rows[3].status.create_time === time &&
        !cards.rows[2].status.create_time && cards.repair.join() === '22' && cards.issues.get(22).time,
        'Foreign card time or unrelated permalink was used as the timeline creation time');

    const gallery = '<div class="topic-pics">' +
        '<a data-original-url="' + cdn + 'raw/public/a.jpg?ck=private-query"><img src="' + cdn + 'small/public/a.jpg"></a>' +
        '<span style="background-image:url(//img.doubanio.com/view/status/l/public/b.jpg)"></span>' +
        '<div data-lazy-src="' + cdn + 'l/public/c.jpg"></div></div>';
    const data = JSON.stringify({images: [{large: {url: cdn + 'raw/public/d.jpg'}},
        {url: cdn + 'l/public/b.jpg'}, 'https://invalid.example/not-a-photo.jpg']});
    const embedded = '<script type="application/json">' + data + '</script>';
    const pictures = read(item(61, gallery + embedded + action(61) +
        '<script>throw new Error("ignored")</script><div class="comments">' + gallery + '</div>'));
    const images = pictures.rows[0].status.images;
    check(images.length === 4 && !pictures.repair.length && images.some(img => img.large.url.endsWith('/raw/public/a.jpg')) &&
        images.some(img => img.large.url.endsWith('/raw/public/d.jpg')) && !/private-query|invalid/.test(JSON.stringify(images)),
        'Lost, duplicated or leaked a gallery URL');
    const compact = read('<div class="status-item" data-sid="63" data-images=\'' + data + '\'>' + action(63) + '</div>' +
        item(64, action(64) + '<div class="attachment"><img data-raw-url="' + cdn + 'raw/public/e.jpg"></div>') +
        item(65, action(65) + '<div class="status-real-wrapper"><div class="status-images" data-images-count="3">' +
            '<img src="' + cdn + 'l/public/f.jpg"></div></div>'));
    check(compact.rows[0].status.images.length === 2 && compact.issues.get(63).minimumImages === 3 &&
        compact.rows[1].status.images[0].large.url.endsWith('/e.jpg') && compact.issues.get(65).minimumImages === 3 &&
        compact.issues.get(65).quote, 'Partial gallery was marked complete or a bare attachment was skipped');
    const empty = '<div class="status-images"><img src="data:,"></div>';
    const suspect = read(item(70, plain + action(70) + empty) + item(71, action(71)) +
        item(72, plain + action(72) + '<div class="status-real-wrapper">' + empty + '</div>') +
        '<div class="status-item"><div class="mod" data-status-id="73">' + plain + action(73) + '</div></div>');
    check(!suspect.unrecoverable && suspect.repair.join() === '70,71,72' && suspect.issues.get(70).images &&
        suspect.issues.get(72).quote && suspect.issues.get(72).images && suspect.rows.at(-1).id === 73,
        'Detail repair lost an outer ID, empty gallery or quote');
    check(read('<div class="status-item"><blockquote><a href="/people/other/status/74/">Citation</a></blockquote></div>').unrecoverable,
        'A citation became an outer ID');
}
