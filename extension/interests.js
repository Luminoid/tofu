import {mediaURL} from './ui/BackupContent.js';

export const INTERESTS_FILENAME = 'douban-interests.json';

// The scheduled snapshot is a flat UTF-8 JSON array, one row per subject.
export function serializeInterests(rows) {
    return JSON.stringify(rows.map(exportInterest));
}

// Douban's timestamp strings without an offset use China Standard Time.
function dateString(value) {
    if (!value) return null;
    let stamp = String(value).trim().replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(stamp)) stamp += '+08:00';
    const time = Date.parse(stamp);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function subjectURL(type, id) {
    if (type === 'game') return 'https://www.douban.com/game/' + id + '/';
    if (type === 'drama') return 'https://www.douban.com/location/drama/' + id + '/';
    return 'https://' + type + '.douban.com/subject/' + id + '/';
}

// Interest IDs identify the user's action and must never stand in for subject IDs.
export function subjectID(item) {
    const value = item?.subject;
    return (typeof value === 'object' ? value?.id : value) ?? item?.subject_id;
}

// Some subjects use a direct cover instead of a size dictionary. Only
// publish Douban image URLs, never tracking parameters or file references.
export function subjectImage(subject) {
    if (!subject) return;
    for (const field of ['pic', 'cover_url', 'cover', 'image', 'icon']) {
        const image = subject[field];
        if (!image) continue;
        for (const size of [image.large, image.normal, image.medium, image.small, image]) {
            const value = typeof size === 'string' ? size : size?.url;
            if (typeof value !== 'string' || !/^(https?:)?\/\//i.test(value.trim())) continue;
            const url = mediaURL(value);
            if (url) return url;
        }
    }
}

export function removedSubject(item, id) {
    const subject = item?.subject;
    if (subject?.is_deleted === true || subject?.removedBySource === true) return true;
    if (typeof subject !== 'object' || subject === null) return true;
    const title = String(subject.title ?? '').trim();
    if (title && title !== String(id)) return false;
    return Object.keys(subject).every(key => ['id', 'title', 'url', 'uri', 'type'].includes(key) || subject[key] == null);
}

// Explicit allowlist so neither the global account database nor the other
// tables, visibility flags and field history are included in this transfer.
export function exportInterest(row) {
    const item = row.interest;
    const subject = item?.subject;
    const id = String(subjectID(item) ?? row.subject);
    if (!/^\d+$/.test(id) || !['movie', 'music', 'book', 'game', 'drama'].includes(row.type)) {
        throw new Error('备份中有无法识别的条目，请检查数据后重试。');
    }
    const rating = Number(item?.rating?.value);
    const result = {
        source: 'douban', id, kind: row.type === 'music' ? 'album' : row.type,
        title: subject?.title || id, url: subjectURL(row.type, id),
        status: item?.status ?? row.status, date: dateString(item?.create_time),
        rating: Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : null,
        description: item?.comment || '',
        tags: Array.isArray(item?.tags) ? item.tags.filter(tag => typeof tag === 'string') : []
    };
    if (row.removedBySource || removedSubject(item, id)) result.removedBySource = true;
    const image = subjectImage(subject);
    if (image) result.image = image;
    const imdbID = subject?.imdb_id || subject?.imdb;
    if (row.type === 'movie' && /^tt\d+$/.test(imdbID)) result.imdbID = imdbID;
    return result;
}
