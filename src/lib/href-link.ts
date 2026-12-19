/**
 * The domain hands out hrefs with a query ("/debts?highlight=…"); the
 * router wants the path and the search apart, or the query ends up encoded
 * into the path.
 */
export function hrefLink(href: string): { to: string; search?: never } {
	const [to, query] = href.split("?");
	return query
		? { to, search: Object.fromEntries(new URLSearchParams(query)) as never }
		: { to };
}
