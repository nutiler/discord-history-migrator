export function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
export function previewBody(text) {
  const body = node('div', undefined, 'content');
  if (!text) return body;
  for (const line of text.split('\n')) {
    const row = node('div');
    if (line.startsWith('> Reply to ')) {
      row.className = 'reply-quote';
      const linked =
        /^> Reply to \[([^\]]+)\]\((https:\/\/discord.com\/channels\/\d+\/\d+\/\d+)\)$/.exec(line);
      if (linked) {
        const link = node('a', linked[1]);
        link.href = linked[2];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.append(node('span', 'Reply to '), link);
      } else row.textContent = line.slice(2);
    } else {
      const url = /^<(https?:\/\/[^>]+)>$/.exec(line);
      if (url) {
        const link = node('a', url[1]);
        link.href = url[1];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.append(link);
      } else row.textContent = line || '\u00a0';
    }
    body.append(row);
  }
  return body;
}
