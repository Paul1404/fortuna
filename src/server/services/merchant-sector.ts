import { companyName } from "@/domain/filing-evidence";

export const sectors = [
	"Bekleidung",
	"Gastronomie",
	"Kaffee und Verpflegungsautomaten",
	"Lebensmittel",
	"Einzelhandel",
	"Hotellerie",
	"Telekommunikation",
	"Versicherung",
	"Energieversorgung",
	"Transport",
	"Software",
	"Automobilindustrie",
	"Verkehr",
	"Gesundheitswesen",
	"Tourismus",
	"Elektronik",
	"Möbel",
	"Baugewerbe",
	"Medien",
	"Logistik",
	"Maschinenbau",
	"Pharmazie",
	"Sport",
	"Bildung",
	"Kosmetik",
	"Unterhaltung",
] as const;
export type Sector = (typeof sectors)[number];
const cache = new Map<string, { until: number; sector?: Sector }>();
let pauseUntil = 0;

export function readSector(data: unknown, name: string): Sector | undefined {
	const rows = (data as { results?: { bindings?: unknown[] } })?.results
		?.bindings;
	if (!Array.isArray(rows) || rows.length !== 1) return;
	const row = rows[0] as Record<string, { value?: string }>;

	if (
		!/^http:\/\/www\.wikidata\.org\/entity\/Q\d+$/.test(
			row?.company?.value ?? "",
		) ||
		row?.name?.value?.toLowerCase() !== name.toLowerCase()
	)
		return;
	const aliases = new Map<string, Sector>([
		["Bekleidungsindustrie", "Bekleidung"],
		["Textilindustrie", "Bekleidung"],
		["Modehandel", "Bekleidung"],
		["Systemgastronomie", "Gastronomie"],
		["Restaurant", "Gastronomie"],
		["Lebensmitteleinzelhandel", "Lebensmittel"],
		["Lebensmittelindustrie", "Lebensmittel"],
		["Versicherungswesen", "Versicherung"],
		["Softwareentwicklung", "Software"],
		["Hotelgewerbe", "Hotellerie"],
		["Automobilhersteller", "Automobilindustrie"],
		["Telekommunikationsunternehmen", "Telekommunikation"],
	]);
	const label = row.sector?.value;
	return label
		? (aliases.get(label) ?? sectors.find((s) => s === label))
		: undefined;
}

export async function researchCompanies(
	rows: Parameters<typeof companyName>[0][],
) {
	const found = new Map<string, Sector>();
	const names = new Set(rows.map(companyName).filter((n): n is string => !!n));
	const signal = AbortSignal.timeout(4500);
	let requests = 0;
	for (const name of names) {
		const cached = cache.get(name);
		if (cached && cached.until > Date.now()) {
			if (cached.sector) found.set(name, cached.sector);
			continue;
		}
		if (signal.aborted || Date.now() < pauseUntil || requests >= 3) break;
		// Require an exact German legal label and a single industry. No free text reaches the model.
		const suffix = name.slice(name.lastIndexOf(" ") + 1).toUpperCase();
		const stem = name.slice(0, name.lastIndexOf(" "));
		const legal =
			suffix === "GMBH" ? "GmbH" : suffix === "LTD" ? "Ltd" : suffix;
		const variants = new Set([
			name,
			name.toUpperCase(),
			stem + " " + legal,
			stem.toLowerCase().replace(/(^|[ -])\p{L}/gu, (s) => s.toUpperCase()) +
				" " +
				legal,
		]);
		const query = `SELECT DISTINCT ?company ?name ?sector WHERE {
 VALUES ?name { ${[...variants].map((v) => `"${v}"@de`).join(" ")} } ?company rdfs:label ?name; wdt:P452 ?industry.
 ?industry rdfs:label ?sector. FILTER(LANG(?sector)="de")
 } LIMIT 2`;
		try {
			requests++;
			const response = await fetch(
				"https://query.wikidata.org/sparql?" +
					new URLSearchParams({ query, format: "json" }),
				{
					signal,
					redirect: "error",
					credentials: "omit",
					headers: {
						"User-Agent": "Fortuna/0.72 (https://github.com/Paul1404/fortuna)",
					},
				},
			);
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new Error("Lookup unavailable");
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let text = "";
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (text.length + value.length > 16384) {
					await reader.cancel();
					throw new Error("Response too large");
				}
				text += decoder.decode(value, { stream: true });
			}
			const sector = readSector(JSON.parse(text), name);
			if (cache.size >= 256) cache.clear();
			cache.set(name, { until: Date.now() + 86400000, sector });
			if (sector) found.set(name, sector);
		} catch {
			pauseUntil = Date.now() + 900000;
			break;
		}
	}
	return found;
}
