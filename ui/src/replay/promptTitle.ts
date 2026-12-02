/** Keep attachments in the original prompt while giving navigation a readable title. */
export function promptTitle(text: string | null | undefined, fallback = 'User prompt'): string {
  if (!text) return fallback;
  const sections = text.split(/^[ \t]*#{0,6}[ \t]*My request:[ \t]*$/im);
  const request = sections[sections.length - 1];
  const line = request.split(/\r?\n/).map((item) => item.trim())
    .find((item) => item && !/^#{0,6}\s*(files (pasted|mentioned|attached)|my request:)/i.test(item)
      && !/^pasted text contains/i.test(item) && !/^(!?\[|<)(file|image|attachment)\b/i.test(item)
      && !/^[-*]?\s*!?\[[^\]]*\]\(<?\/(?:Users|var\/folders|private\/var|tmp|home)\//i.test(item)
      && !/^[-*]?\s*["`]?\/?(?:Users|var\/folders|private\/var|tmp|home)\//i.test(item));
  const title = line?.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim();
  if (!title) return fallback;
  if (title.length <= 112) return title;
  const prefix = title.slice(0, 111);
  const space = prefix.lastIndexOf(' ');
  return `${space > 80 ? prefix.slice(0, space) : prefix}…`;
}
