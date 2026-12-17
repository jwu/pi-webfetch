export async function convertHtmlWithDefuddle(html: string, url: string): Promise<string> {
  const { Defuddle } = await import('defuddle/node');
  const result = await Defuddle(html, url, {
    markdown: true,
    useAsync: false,
  });
  const markdown = result.contentMarkdown ?? result.content;

  if (!markdown || !markdown.trim()) {
    throw new Error('Defuddle returned empty markdown content.');
  }

  // Exact-selector cleanup can remove repeated inline author names on collection pages.
  const missingAuthors = (text: string) => text.match(/(?:^|[^\p{L}])by[ \t]*$/gimu)?.length ?? 0;
  if (missingAuthors(markdown) >= 2) {
    const retry = await Defuddle(html, url, {
      markdown: true,
      useAsync: false,
      removeExactSelectors: false,
    }).catch(() => undefined);
    const alternative = retry?.contentMarkdown ?? retry?.content;
    if (
      alternative &&
      alternative.length > markdown.length &&
      missingAuthors(alternative) < missingAuthors(markdown)
    )
      return alternative;
  }
  return markdown;
}
