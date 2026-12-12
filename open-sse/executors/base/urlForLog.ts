/** A URL for an error text or a log line: without its query, where a key can travel (?key=). */
export function urlWithoutQuery(url: string): string {
  const at = url.indexOf("?");
  return at === -1 ? url : url.slice(0, at);
}
