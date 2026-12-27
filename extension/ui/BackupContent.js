// Restored messages can contain old HTML. Rebuild text and links in an
// inert template so opening a conversation never loads embedded resources.
export function webLink(value) {
    if (!value) return null;
    try {
        const url = new URL(value, 'https://www.douban.com/');
        if (url.username || url.password || url.port || !['http:', 'https:'].includes(url.protocol)) return null;
        return url;
    } catch {
        return null;
    }
}

export function mediaURL(value) {
    const url = webLink(value);
    if (!url || !/(^|\.)douban(io)?\.com$/.test(url.hostname)) return '';
    url.protocol = 'https:';
    url.search = url.hash = '';
    return url.href;
}

export function messageContent(html) {
    const template = document.createElement('template');
    template.innerHTML = html || '';
    const result = document.createDocumentFragment();
    function append(node) {
        if (node.nodeType === Node.TEXT_NODE) {
            result.append(node.data);
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE || node.matches('script, style, iframe, object, embed, svg, math')) return;
        if (node.matches('a, img')) {
            const image = node.matches('img');
            const url = webLink(node.getAttribute(image ? 'src' : 'href'));
            const label = (image ? node.alt : node.textContent) || (image ? '查看图片' : '查看链接');
            if (!url) {
                result.append(label);
                return;
            }
            const link = document.createElement('a');
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = label;
            result.append(link);
            return;
        }
        for (const child of node.childNodes) append(child);
        if (node.matches('br, p, div, li')) result.append(document.createElement('br'));
    }
    for (const child of template.content.childNodes) append(child);
    return result;
}

export function appendStatusImages(container, images) {
    if (!Array.isArray(images)) return;
    for (const item of images) {
        const normal = mediaURL(item?.normal?.url);
        const large = mediaURL(item?.large?.url);
        if (!normal && !large) continue;
        const column = document.createElement('div');
        column.className = 'column is-one-third';
        const frame = document.createElement('figure');
        frame.className = 'image preview is-128x128';
        const image = document.createElement('img');
        image.src = normal || large;
        image.dataset.src = large || normal;
        frame.append(image);
        column.append(frame);
        container.classList.remove('is-hidden');
        container.append(column);
    }
}
