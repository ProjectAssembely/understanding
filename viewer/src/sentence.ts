// The first sentence of a docstring or README line, for short labels. Underlines that mark a
// heading in reStructuredText or Markdown (a line of only ~ = - * # ^) are dropped, and a heading
// on its own line ends at its line break, so "Requests HTTP Library\n~~~~~\n\nRequests is ..."
// gives "Requests HTTP Library", not the title run into its underline.

const UNDERLINE = /^\s*([~=\-*#^`"'+_.])\1{2,}\s*$/;

export function firstSentence(s: string): string;
export function firstSentence(s: string | null | undefined): string | undefined;
export function firstSentence(s: string | null | undefined): string | undefined {
  if (!s) return undefined;
  const lines = s.split(/\r?\n/).filter((l) => !UNDERLINE.test(l));
  const text = lines.join("\n").trim().replace(/^#+\s*/, "");
  const head = text.match(/^([^\n]+)\n\s*\n/); // a first line standing alone, then a blank line
  if (head && !/[.!?:,;]$/.test(head[1].trim())) return head[1].trim();
  const flat = text.replace(/\s+/g, " ");
  return (flat.match(/^.*?[.!?](\s|$)/)?.[0] ?? flat).trim();
}
