import { useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
	Building2,
	FileSpreadsheet,
	KeyRound,
	Link2,
	Plus,
	RefreshCw,
	Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { TradingAccessSection } from "@/components/broker-order";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty";
import { Input, NativeSelect } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useFilingNotice } from "@/lib/filing-notice";
import { useFormat } from "@/lib/format";
import { reportError, str, useInvalidateAll } from "@/lib/forms";
import { orpc } from "@/lib/orpc";

const BANK_PROVIDER_LABELS: Record<string, string> = {
	"enable-banking": "Enable Banking",
};

const SOURCE_STATUS_LABELS: Record<string, string> = {
	active: "Aktiv",
	pending: "Wartet",
	expired: "Abgelaufen",
	error: "Fehler",
	disconnected: "Getrennt",
};

/** The result a bank or Remise redirect leaves in the URL, validated. */
export type ConnectionResult = {
	bank?: "connected" | "error";
	imported?: number;
	remise?: "connected" | "error";
};

export function connectionResultSearch(
	search: Record<string, unknown>,
): ConnectionResult {
	return {
		bank:
			search.bank === "connected" || search.bank === "error"
				? search.bank
				: undefined,
		imported:
			typeof search.imported === "string" || typeof search.imported === "number"
				? Number(search.imported)
				: undefined,
		remise:
			search.remise === "connected" || search.remise === "error"
				? search.remise
				: undefined,
	};
}

/** What the connections section needs before it renders. */
export function connectionsQueries() {
	return [
		orpc.connections.list.queryOptions(),
		orpc.providerCredentials.enableBankingStatus.queryOptions(),
		orpc.remise.status.queryOptions(),
		orpc.kataster.status.queryOptions(),
		orpc.investments.sourceStatus.queryOptions(),
		orpc.scalable.status.queryOptions(),
		orpc.accounts.list.queryOptions({ input: {} }),
	] as const;
}

/** Bank, depot and service connections: a section of Einstellungen › Datenquellen. */
export function ConnectionsPanel({
	search,
	onResultShown,
}: {
	search: ConnectionResult;
	/** Clears the redirect result from the URL once it has been reported. */
	onResultShown: () => void;
}) {
	const { data: connections } = useSuspenseQuery(
		orpc.connections.list.queryOptions(),
	);
	const { data: enableBankingCredential } = useSuspenseQuery(
		orpc.providerCredentials.enableBankingStatus.queryOptions(),
	);
	const { data: remiseStatus } = useSuspenseQuery(
		orpc.remise.status.queryOptions(),
	);
	const { data: katasterStatus } = useSuspenseQuery(
		orpc.kataster.status.queryOptions(),
	);
	const { data: scalableStatus } = useSuspenseQuery(
		orpc.investments.sourceStatus.queryOptions(),
	);
	const { data: hostedStatus } = useSuspenseQuery({
		...orpc.scalable.status.queryOptions(),
		refetchInterval: 5000,
	});
	const { data: accountRows } = useSuspenseQuery(
		orpc.accounts.list.queryOptions({ input: {} }),
	);
	const f = useFormat();
	const invalidate = useInvalidateAll();
	const notifyFiled = useFilingNotice();
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const interval = window.setInterval(() => setNow(new Date()), 30_000);
		return () => window.clearInterval(interval);
	}, []);
	const [enableBankingOpen, setEnableBankingOpen] = useState(false);
	const [uploadingKey, setUploadingKey] = useState(false);
	const [renewKataster, setRenewKataster] = useState(false);
	const [connectingKataster, setConnectingKataster] = useState(false);
	const [scalableDevicePrompt, setScalableDevicePrompt] = useState<{
		url: string;
		code: string;
		expiresAt: number;
	} | null>(null);
	const lastHostedSyncSeen = useRef<number | null>(null);
	const connectHosted = useMutation(
		orpc.scalable.connect.mutationOptions({
			onSuccess: async (prompt) => {
				setScalableDevicePrompt(prompt);
				await invalidate();
			},
			onError: reportError,
		}),
	);
	const syncHosted = useMutation(
		orpc.scalable.sync.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.info(
					result.started
						? "Scalable-Abgleich gestartet"
						: "Scalable-Abgleich läuft bereits",
				);
			},
			onError: reportError,
		}),
	);
	const disconnectHosted = useMutation(
		orpc.scalable.disconnect.mutationOptions({
			onSuccess: async () => {
				setScalableDevicePrompt(null);
				await invalidate();
				toast.success(
					"Scalable getrennt. Die letzten Depotwerte bleiben sichtbar.",
				);
			},
			onError: reportError,
		}),
	);
	const linkScalableAccount = useMutation(
		orpc.investments.linkScalableAccount.mutationOptions({
			onSuccess: () => invalidate(),
			onError: reportError,
		}),
	);
	useEffect(() => {
		if (scalableDevicePrompt && hostedStatus.status === "active") {
			setScalableDevicePrompt(null);
			void invalidate();
			toast.success("Scalable verbunden. Depotabgleich läuft.");
		}
	}, [hostedStatus.status, scalableDevicePrompt, invalidate]);
	useEffect(() => {
		const syncedAt = hostedStatus.lastSyncAt?.getTime() ?? null;
		if (syncedAt && syncedAt !== lastHostedSyncSeen.current) {
			lastHostedSyncSeen.current = syncedAt;
			void invalidate();
		}
	}, [hostedStatus.lastSyncAt, invalidate]);
	const sync = useMutation(
		orpc.connections.sync.mutationOptions({
			onSuccess: async (r) => {
				await invalidate();
				toast.success(
					[
						`${r.imported} Transaktionen importiert`,
						...(r.promoted > 0 ? [`${r.promoted} Vormerkungen gebucht`] : []),
						`${r.duplicates - r.promoted} Duplikate`,
						`${r.accountsLinked} neue Konten`,
					].join(", "),
				);
				notifyFiled(r.filed?.transactionIds);
			},
			onError: reportError,
		}),
	);
	const disconnect = useMutation(
		orpc.connections.disconnect.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.success(
					result.removed
						? "Verbindung getrennt und entfernt"
						: "Verbindung getrennt; Daten bleiben erhalten",
				);
			},
			onError: reportError,
		}),
	);
	const removeConnection = useMutation(
		orpc.connections.remove.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.success(
					result.accountsDetached
						? `Verbindung entfernt; ${result.accountsDetached} ${
								result.accountsDetached === 1
									? "Konto bleibt"
									: "Konten bleiben"
							} ohne Anbieter erhalten`
						: "Verbindung entfernt",
				);
			},
			onError: reportError,
		}),
	);
	const deleteEnableBankingCredential = useMutation(
		orpc.providerCredentials.deleteEnableBanking.mutationOptions({
			onSuccess: async () => {
				await invalidate();
				toast.success("Enable-Banking-Schlüssel gelöscht");
			},
			onError: reportError,
		}),
	);
	const testEnableBankingCredential = useMutation(
		orpc.providerCredentials.testEnableBanking.mutationOptions({
			onSuccess: (result) => {
				toast.success(
					`Enable Banking erreichbar: ${result.environment}, ${result.active ? "aktiv" : "inaktiv"}, ${result.germanInstitutionCount} deutsche Institute`,
				);
			},
			onError: reportError,
		}),
	);
	const {
		data: enableBankingInstitutions = [],
		isLoading: institutionsLoading,
	} = useQuery({
		...orpc.providerCredentials.enableBankingInstitutions.queryOptions(),
		enabled: enableBankingOpen,
	});
	const beginEnableBankingConnection = useMutation(
		orpc.providerCredentials.beginEnableBankingConnection.mutationOptions({
			onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
			onError: reportError,
		}),
	);
	const reconnect = useMutation(
		orpc.connections.reconnect.mutationOptions({
			onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
			onError: reportError,
		}),
	);
	const connectRemise = useMutation(
		orpc.remise.connect.mutationOptions({
			onSuccess: ({ redirectUrl }) => window.location.assign(redirectUrl),
			onError: reportError,
		}),
	);
	const cancelRemise = useMutation(
		orpc.remise.cancel.mutationOptions({
			onSuccess: async () => {
				await invalidate();
			},
			onError: reportError,
		}),
	);
	const syncRemise = useMutation(
		orpc.remise.sync.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.success(
					`Remise abgeglichen: ${result.created} neu, ${result.updated} aktualisiert, ${result.merged} Dubletten zusammengeführt, ${result.deactivated} abgeschlossen`,
				);
			},
			onError: reportError,
		}),
	);
	const disconnectRemise = useMutation(
		orpc.remise.disconnect.mutationOptions({
			onSuccess: async () => {
				await invalidate();
				toast.success(
					"Remise getrennt; synchronisierte Sachwerte bleiben erhalten",
				);
			},
			onError: reportError,
		}),
	);
	// Only worth showing once PayPal is actually connected through a bank.
	const paypalViaBank = connections.some((row) =>
		/paypal/i.test(row.institutionName),
	);
	const linkFunding = useMutation(
		orpc.paypalFunding.link.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.success(
					result.linked > 0
						? `${result.linked} ${result.linked === 1 ? "Aufladung" : "Aufladungen"} zugeordnet — sie zählen nicht mehr doppelt`
						: "Keine weiteren Paare gefunden",
				);
			},
			onError: reportError,
		}),
	);
	const disconnectKataster = useMutation(
		orpc.kataster.disconnect.mutationOptions({
			onSuccess: async () => {
				await invalidate();
				toast.success("Kataster getrennt");
			},
			onError: reportError,
		}),
	);
	useEffect(() => {
		if (search.bank === "connected") {
			toast.success(
				`Bank verbunden${search.imported ? `, ${search.imported} Transaktionen importiert` : ""}`,
			);
		}
		if (search.bank === "error") {
			toast.error("Bankverbindung konnte nicht abgeschlossen werden");
		}
		if (search.remise === "connected") {
			toast.success(
				`Remise verbunden${search.imported ? `, ${search.imported} Sachwerte abgeglichen` : ""}`,
			);
		}
		if (search.remise === "error") {
			toast.error("Remise-Verbindung konnte nicht abgeschlossen werden");
		}
		// The result describes one redirect. Left in the URL it replays on every
		// reload, so an old failure keeps reporting itself as a new one.
		if (search.bank || search.remise) onResultShown();
	}, [search.bank, search.imported, search.remise, onResultShown]);

	return (
		<div className="space-y-5">
			<PageHeader
				level={2}
				title="Bankverbindungen"
				subtitle="Fortuna prüft beim Öffnen, welche Konten einen Abgleich benötigen."
				actions={
					enableBankingCredential.configured ? (
						<Button onClick={() => setEnableBankingOpen(true)}>
							<Plus /> Bank verbinden
						</Button>
					) : null
				}
			/>

			<Card>
				{connections.length === 0 ? (
					<EmptyState
						title="Noch keine Bank verbunden"
						action={
							!enableBankingCredential.configured ? (
								<div className="flex flex-wrap justify-center gap-2">
									<Button asChild size="sm" variant="outline">
										<a href="#bankzugang">
											<KeyRound />
											Schlüssel hinterlegen
										</a>
									</Button>
									<Button asChild size="sm" variant="ghost">
										<a href="#csv">
											<FileSpreadsheet />
											CSV importieren
										</a>
									</Button>
								</div>
							) : null
						}
						description={
							enableBankingCredential.configured
								? "Nach der Freigabe ruft Fortuna Kontostände und Buchungen ab."
								: "Für den Bankabgleich zuerst den Schlüssel unter Enable Banking hinterlegen. Der CSV-Import funktioniert auch ohne Schlüssel."
						}
					/>
				) : (
					<Table stacked>
						<TableHeader>
							<TableRow>
								<TableHead>Institut</TableHead>
								<TableHead>Anbieter</TableHead>
								<TableHead>Status</TableHead>
								<TableHead className="hidden md:table-cell">
									Letzter Abgleich
								</TableHead>
								<TableHead className="hidden md:table-cell">
									Zustimmung bis
								</TableHead>
								<TableHead className="text-right">Konten</TableHead>
								<TableHead />
							</TableRow>
						</TableHeader>
						<TableBody>
							{connections.map((c) => (
								<TableRow key={c.id}>
									<TableCell
										label="Institut"
										className="text-text wrap-anywhere"
									>
										{c.institutionName}
										{c.lastError ? (
											<span className="block text-[11px] text-negative">
												{c.lastError}
											</span>
										) : null}
										{c.status === "active" &&
										c.accountCount === 0 &&
										c.lastSyncAt ? (
											<span className="block text-[11px] text-text-muted">
												Freigabe erteilt, aber die Bank teilt kein Konto: bei
												Enable Banking das Konto verknüpfen und danach hier neu
												verbinden.
											</span>
										) : null}
										{c.provider === "enable-banking" &&
										!c.canSync &&
										!c.canReconnect &&
										c.status !== "disconnected" ? (
											<span className="block text-[11px] text-text-muted">
												Freigabe in Fortuna noch offen. Bankanmeldung beenden
												oder unten erneut verbinden.
											</span>
										) : null}
										{c.automaticRetryAt && c.automaticRetryAt > now ? (
											<span className="block text-[11px] text-text-muted">
												Erneuter Versuch frühestens{" "}
												{f.dateTime(c.automaticRetryAt)}
											</span>
										) : null}
									</TableCell>
									<TableCell label="Anbieter" className="text-text-secondary">
										{BANK_PROVIDER_LABELS[c.provider] ?? c.provider}
									</TableCell>
									<TableCell label="Status">
										<Badge
											variant={
												c.status === "active" && !c.canReconnect
													? "positive"
													: c.status === "error"
														? "negative"
														: "default"
											}
										>
											{{
												pending: "Wartet auf Freigabe",
												active: "Aktiv",
												expired: "Abgelaufen",
												error: "Fehler",
												disconnected: "Getrennt",
											}[c.canReconnect ? "expired" : c.status] ?? c.status}
										</Badge>
									</TableCell>
									<TableCell
										label="Letzter Abgleich"
										className="font-mono text-xs text-text-muted sm:max-md:hidden"
									>
										{c.lastSyncAt ? f.dateTime(c.lastSyncAt) : "nie"}
									</TableCell>
									<TableCell
										label="Zustimmung bis"
										className="font-mono text-xs text-text-muted sm:max-md:hidden"
									>
										{c.consentExpiresAt ? f.dateTime(c.consentExpiresAt) : "—"}
									</TableCell>
									<TableCell label="Konten" className="text-right">
										{c.accountCount}
									</TableCell>
									<TableCell className="text-right">
										<div className="flex flex-wrap justify-end gap-1">
											{c.canReconnect ? (
												<Button
													size="sm"
													disabled={
														reconnect.isPending ||
														disconnect.isPending ||
														removeConnection.isPending ||
														Boolean(
															c.automaticRetryAt && c.automaticRetryAt > now,
														)
													}
													onClick={() => reconnect.mutate({ id: c.id })}
												>
													<RefreshCw />
													Erneut verbinden
												</Button>
											) : null}
											{c.canSync &&
											!(
												c.status === "active" &&
												c.lastSyncAt &&
												c.accountCount === 0
											) ? (
												<Button
													variant="ghost"
													size="sm"
													onClick={() => sync.mutate({ id: c.id })}
													disabled={
														sync.isPending ||
														Boolean(
															c.automaticRetryAt && c.automaticRetryAt > now,
														)
													}
												>
													<RefreshCw /> Abgleichen
												</Button>
											) : null}
											{c.status !== "disconnected" ? (
												<Button
													variant="ghost"
													size="sm"
													className="text-text-muted"
													disabled={disconnect.isPending || reconnect.isPending}
													onClick={() => {
														if (
															confirm(
																c.accountCount
																	? "Verbindung trennen? Konten und Transaktionen bleiben erhalten; das Anbieter-Token wird gelöscht."
																	: "Verbindung trennen? Sie hat keine Konten angelegt und wird deshalb ganz entfernt.",
															)
														)
															disconnect.mutate({ id: c.id });
													}}
												>
													Trennen
												</Button>
											) : null}
											<Button
												variant="ghost"
												size="sm"
												className="text-text-muted"
												disabled={
													removeConnection.isPending || reconnect.isPending
												}
												onClick={() => {
													if (
														confirm(
															c.accountCount
																? `Verbindung entfernen? ${c.accountCount} ${
																		c.accountCount === 1 ? "Konto" : "Konten"
																	} und alle Transaktionen bleiben erhalten, verlieren aber die Anbieterverknüpfung und werden nicht mehr abgeglichen.`
																: "Verbindung entfernen? Sie verschwindet aus der Liste.",
														)
													)
														removeConnection.mutate({ id: c.id });
												}}
											>
												<Trash2 /> Entfernen
											</Button>
										</div>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</Card>
			<Card>
				<CardHeader
					title="Scalable Capital"
					subtitle="Automatischer Depotabgleich, nur lesend"
					action={
						<Badge
							variant={
								hostedStatus.status === "error" ||
								hostedStatus.status === "expired"
									? "negative"
									: hostedStatus.status === "active" ||
											scalableStatus.status === "active"
										? "positive"
										: scalableStatus.status === "error"
											? "negative"
											: "default"
							}
						>
							{hostedStatus.status === "error" ||
							hostedStatus.status === "expired"
								? "Fehler"
								: hostedStatus.status === "active"
									? "Verbunden"
									: hostedStatus.status === "pending"
										? "Freigabe läuft"
										: scalableStatus.status === "active"
											? scalableStatus.method === "cli"
												? "Verbunden"
												: "CSV importiert"
											: scalableStatus.status === "error"
												? "Fehler"
												: "nicht verbunden"}
						</Badge>
					}
				/>
				<CardBody className="space-y-3 text-sm">
					<p>
						Aktivieren Sie im Web unter „Profil und Sicherheit“ die Option
						„Agentic Investing“. Verbinden Sie das Depot anschließend per
						Gerätecode.
					</p>
					<div className="border-l-2 border-brand/40 pl-3 text-xs text-text-secondary">
						<p className="mb-1 font-medium text-text">
							Die Freigabe bei Scalable umfasst auch den Handel.
						</p>
						Fortuna speichert Zugang und Signierschlüssel verschlüsselt und
						liest mit dieser Anmeldung nur Depot, Guthaben und Transaktionen.
						Jede Order erfordert eine separate Handelsfreigabe und Ihre
						Bestätigung.
					</div>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							disabled={connectHosted.isPending}
							onClick={() => connectHosted.mutate(undefined)}
						>
							{hostedStatus.status === "pending"
								? "Anmeldecode anzeigen"
								: hostedStatus.configured
									? "Scalable neu verbinden"
									: "Mit Scalable verbinden"}
						</Button>
						{hostedStatus.configured ? (
							<Button
								type="button"
								variant="outline"
								disabled={
									hostedStatus.status === "expired" ||
									syncHosted.isPending ||
									hostedStatus.syncing
								}
								onClick={() => syncHosted.mutate(undefined)}
							>
								<RefreshCw />{" "}
								{syncHosted.isPending || hostedStatus.syncing
									? "Abgleich läuft"
									: "Jetzt abgleichen"}
							</Button>
						) : null}
						{hostedStatus.status !== "disconnected" ? (
							<Button
								type="button"
								variant="ghost"
								disabled={disconnectHosted.isPending}
								onClick={() => {
									if (
										confirm(
											"Scalable trennen? Die gespeicherte Verbindung wird entfernt; abgerufene Depotwerte bleiben erhalten. Die Freigabe lässt sich bei Scalable widerrufen.",
										)
									)
										disconnectHosted.mutate(undefined);
								}}
							>
								Trennen
							</Button>
						) : null}
					</div>
					{hostedStatus.lastSyncAt ||
					scalableStatus.lastSyncAt ||
					scalableStatus.valuationAt ? (
						<div className="text-xs text-text-muted">
							{hostedStatus.lastSyncAt || scalableStatus.lastSyncAt ? (
								<p>
									Letzter Abgleich:{" "}
									{f.dateTime(
										hostedStatus.lastSyncAt ?? scalableStatus.lastSyncAt,
									)}
								</p>
							) : null}
							{scalableStatus.valuationAt ? (
								<p>
									Bewertung: {f.dateTime(scalableStatus.valuationAt)}
									{scalableStatus.stale ? " (letzter verfügbarer Stand)" : null}
								</p>
							) : null}
						</div>
					) : null}
					{hostedStatus.configured ? <TradingAccessSection /> : null}
					{scalableStatus.accounts.map((source) => (
						<div
							key={source.id}
							className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-2"
						>
							<div>
								<span className="font-medium wrap-anywhere">
									{source.label}
								</span>
								<span className="block text-xs text-text-muted">
									{source.method === "cli"
										? "Depotabgleich"
										: "früherer CSV-Import"}{" "}
									({SOURCE_STATUS_LABELS[source.status] ?? "—"})
								</span>
							</div>
							<Field
								label="Doppelt erfasstes Fortuna-Konto ersetzen"
								htmlFor={`scalable-link-${source.id}`}
							>
								<NativeSelect
									id={`scalable-link-${source.id}`}
									value={source.linkedAccountId ?? ""}
									onChange={(event) =>
										linkScalableAccount.mutate({
											sourceAccountId: source.id,
											linkedAccountId: event.target.value || null,
										})
									}
								>
									<option value="">Keines</option>
									{accountRows.map((account) => (
										<option key={account.id} value={account.id}>
											{account.name}
										</option>
									))}
								</NativeSelect>
							</Field>
						</div>
					))}
					{hostedStatus.lastError || scalableStatus.lastError ? (
						<p
							className={
								hostedStatus.status === "error" ||
								hostedStatus.status === "expired" ||
								(!hostedStatus.lastError && scalableStatus.status === "error")
									? "text-negative"
									: "text-warning"
							}
						>
							{hostedStatus.lastError ?? scalableStatus.lastError}
						</p>
					) : null}
				</CardBody>
			</Card>
			<Dialog
				open={Boolean(scalableDevicePrompt)}
				onOpenChange={(open) => {
					if (!open) setScalableDevicePrompt(null);
				}}
			>
				<DialogContent
					title="Scalable freigeben"
					description="Den Gerätecode auf der Scalable-Anmeldeseite bestätigen."
				>
					<p className="text-sm text-text-secondary">
						Fortuna erhält weder Passwort noch 2FA-Code. Die Freigabe läuft
						ungefähr zehn Minuten.
					</p>
					<p className="rounded-md border border-border bg-surface-sunken p-3 font-mono text-lg tracking-widest">
						{scalableDevicePrompt?.code}
					</p>
					{scalableDevicePrompt ? (
						<Button asChild>
							<a
								href={scalableDevicePrompt.url}
								target="_blank"
								rel="noopener noreferrer"
							>
								Scalable-Anmeldung öffnen
							</a>
						</Button>
					) : null}
					<p className="text-xs text-warning">
						Scalable gewährt der CLI keine serverseitig begrenzte
						Leseberechtigung. Fortuna speichert die Sitzung verschlüsselt und
						verwendet ausschließlich feste Lesebefehle.
					</p>
				</DialogContent>
			</Dialog>
			<Card>
				<CardHeader
					title="Kataster"
					subtitle="Hosting-Kosten, Abrechnung und Marge direkt in Fortuna"
					action={<IntegrationBadge status={katasterStatus.status} />}
				/>
				<CardBody className="space-y-4">
					{katasterStatus.configured && !renewKataster ? (
						<div className="flex flex-wrap gap-2">
							<Button
								type="button"
								disabled={disconnectKataster.isPending}
								onClick={() => setRenewKataster(true)}
							>
								<Link2 /> Erneut verbinden
							</Button>
							<Button
								type="button"
								variant="ghost"
								disabled={disconnectKataster.isPending}
								onClick={() => {
									if (
										confirm(
											"Kataster trennen? Das gespeicherte Token wird gelöscht; die Betriebsübersicht ist danach leer.",
										)
									)
										disconnectKataster.mutate(undefined);
								}}
							>
								Trennen
							</Button>
						</div>
					) : (
						<>
							<p className="text-sm text-text-secondary">
								Öffnen Sie die{" "}
								<a
									className="text-brand underline"
									href={new URL("/settings", katasterStatus.baseUrl).href}
									target="_blank"
									rel="noreferrer"
								>
									Kataster-Einstellungen
								</a>{" "}
								und erstellen Sie unter „MCP-Zugriffstoken“ ein neues Token ohne
								Schreibzugriff. Kopieren Sie es hierher. Fortuna speichert es
								erst nach erfolgreicher Prüfung verschlüsselt.
							</p>
							<form
								className="grid gap-3 sm:grid-cols-2"
								onSubmit={async (event) => {
									event.preventDefault();
									const form = event.currentTarget;
									setConnectingKataster(true);
									try {
										const response = await fetch("/api/integrations/kataster", {
											method: "POST",
											body: new FormData(form),
										});
										if (!response.ok)
											throw new Error(
												(await response.text()) ||
													"Kataster konnte nicht verbunden werden",
											);
										form.reset();
										setRenewKataster(false);
										await invalidate();
										toast.success("Kataster verbunden und geprüft");
									} catch (error) {
										reportError(error);
									} finally {
										setConnectingKataster(false);
									}
								}}
							>
								<Field label="Kataster-Adresse" htmlFor="kataster-url">
									<Input
										id="kataster-url"
										name="baseUrl"
										type="url"
										defaultValue={katasterStatus.baseUrl}
										required
									/>
								</Field>
								<Field
									label={
										katasterStatus.configured
											? "Neues Nur-Lese-Token"
											: "Nur-Lese-Token"
									}
									htmlFor="kataster-token"
								>
									<Input
										id="kataster-token"
										name="token"
										type="password"
										autoComplete="new-password"
										required
									/>
								</Field>
								<div className="flex flex-wrap gap-2 sm:col-span-2">
									<Button type="submit" disabled={connectingKataster}>
										<Building2 />
										{connectingKataster
											? "Prüfung läuft…"
											: "Prüfen und verbinden"}
									</Button>
									{katasterStatus.configured && (
										<Button
											type="button"
											variant="ghost"
											disabled={connectingKataster}
											onClick={() => setRenewKataster(false)}
										>
											Abbrechen
										</Button>
									)}
								</div>
							</form>
						</>
					)}
				</CardBody>
			</Card>
			{paypalViaBank ? (
				<Card>
					<CardHeader
						title="PayPal-Aufladungen"
						subtitle="Damit dieselbe Zahlung nicht zweimal als Ausgabe zählt"
					/>
					<CardBody className="space-y-3">
						<p className="text-sm text-text-secondary">
							Beim Abgleich ordnet Fortuna die Abbuchung vom Girokonto der
							passenden PayPal-Zahlung zu. Nur die Zahlung an den Händler zählt
							als Ausgabe.
						</p>
						<div>
							<Button
								variant="outline"
								disabled={linkFunding.isPending}
								onClick={() => linkFunding.mutate(undefined)}
							>
								{linkFunding.isPending
									? "Sucht Paare …"
									: "Auch rückwirkend zuordnen"}
							</Button>
						</div>
					</CardBody>
				</Card>
			) : null}
			<Card>
				<CardHeader
					title="Remise"
					subtitle="Verkaufsbestand automatisch als Sachwerte übernehmen"
					action={<IntegrationBadge status={remiseStatus.status} />}
				/>
				<CardBody className="space-y-3">
					<p className="text-sm text-text-secondary">
						Aktive Remise-Gegenstände landen im Bereich Sachwerte unter
						„Remise“. Fortuna verwendet zuerst den Zielpreis, sonst den
						freigegebenen Angebotspreis. Abgeschlossene Gegenstände werden aus
						dem aktiven Nettovermögen genommen.
					</p>
					{remiseStatus.configured ||
					remiseStatus.lastError ||
					remiseStatus.assetCount > 0 ? (
						<div className="rounded-md border border-border bg-surface-sunken p-3 text-xs text-text-secondary">
							<p>
								{remiseStatus.assetCount} Sachwerte
								{remiseStatus.lastSyncAt
									? ` · zuletzt ${f.dateTime(remiseStatus.lastSyncAt)}`
									: " · noch nicht abgeglichen"}
							</p>
							{remiseStatus.lastError ? (
								<p className="mt-1 text-negative">{remiseStatus.lastError}</p>
							) : null}
						</div>
					) : null}
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							onClick={() => connectRemise.mutate({})}
							disabled={
								connectRemise.isPending ||
								cancelRemise.isPending ||
								disconnectRemise.isPending ||
								syncRemise.isPending
							}
						>
							<Link2 />
							{remiseStatus.attempt
								? "Erneut versuchen"
								: remiseStatus.configured ||
										remiseStatus.status === "expired" ||
										remiseStatus.status === "error"
									? "Erneut verbinden"
									: "Mit Remise verbinden"}
						</Button>
						{remiseStatus.attempt && (
							<Button
								type="button"
								variant="ghost"
								disabled={connectRemise.isPending || cancelRemise.isPending}
								onClick={() => {
									if (remiseStatus.attempt)
										cancelRemise.mutate({ attempt: remiseStatus.attempt });
								}}
							>
								Abbrechen
							</Button>
						)}
						{remiseStatus.configured ? (
							<>
								{remiseStatus.status !== "expired" && (
									<Button
										variant="outline"
										type="button"
										onClick={() => syncRemise.mutate({})}
										disabled={
											syncRemise.isPending ||
											connectRemise.isPending ||
											disconnectRemise.isPending
										}
									>
										<RefreshCw /> Abgleichen
									</Button>
								)}
								<Button
									type="button"
									variant="ghost"
									onClick={() => {
										if (
											confirm(
												"Remise trennen? Übernommene Sachwerte bleiben erhalten, werden aber nicht mehr abgeglichen.",
											)
										)
											disconnectRemise.mutate({});
									}}
									disabled={
										disconnectRemise.isPending ||
										connectRemise.isPending ||
										syncRemise.isPending
									}
								>
									Trennen
								</Button>
							</>
						) : null}
					</div>
				</CardBody>
			</Card>
			<Card id="bankzugang" className="scroll-mt-24">
				<CardHeader
					title="Enable Banking"
					subtitle="Anwendungs-ID und privater RSA-Schlüssel für den Bankabgleich"
					action={
						<Badge
							variant={
								enableBankingCredential.configured ? "positive" : "default"
							}
						>
							{enableBankingCredential.configured
								? "eingerichtet"
								: "nicht eingerichtet"}
						</Badge>
					}
				/>
				<CardBody className="space-y-4">
					{enableBankingCredential.configured ? (
						<div className="rounded-md border border-border bg-surface-sunken p-3 text-xs text-text-secondary">
							<p>
								Anwendungs-ID:{" "}
								<code className="font-mono text-text wrap-anywhere">
									{enableBankingCredential.applicationId}
								</code>
							</p>
							<p className="mt-1">
								Schlüsselfingerabdruck:{" "}
								<code className="font-mono text-text wrap-anywhere">
									{enableBankingCredential.keyFingerprint?.slice(0, 16)}…
								</code>
							</p>
							{enableBankingCredential.updatedAt ? (
								<p className="mt-1">
									Gespeichert: {f.dateTime(enableBankingCredential.updatedAt)}
								</p>
							) : null}
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="mt-3"
								disabled={testEnableBankingCredential.isPending}
								onClick={() => testEnableBankingCredential.mutate(undefined)}
							>
								<RefreshCw /> Zugang testen
							</Button>
							<Button
								type="button"
								size="sm"
								className="mt-3 ml-2"
								onClick={() => setEnableBankingOpen(true)}
							>
								<Plus /> Bank verbinden
							</Button>
						</div>
					) : null}
					<form
						className="grid gap-3 sm:grid-cols-2"
						onSubmit={async (event) => {
							event.preventDefault();
							const form = event.currentTarget;
							setUploadingKey(true);
							try {
								const response = await fetch(
									"/api/provider-credentials/enable-banking",
									{
										method: "POST",
										body: new FormData(form),
									},
								);
								if (!response.ok) {
									throw new Error(
										(await response.text()) ||
											"Schlüssel konnte nicht gespeichert werden",
									);
								}
								form.reset();
								await invalidate();
								toast.success("Enable-Banking-Schlüssel sicher gespeichert");
							} catch (error) {
								reportError(error);
							} finally {
								setUploadingKey(false);
							}
						}}
					>
						<Field label="Anwendungs-ID" htmlFor="eb-app-id">
							<Input
								id="eb-app-id"
								name="applicationId"
								defaultValue={enableBankingCredential.applicationId ?? ""}
								placeholder="Anwendungs-ID einfügen"
								required
								className="font-mono"
							/>
						</Field>
						<Field
							label={
								enableBankingCredential.configured
									? "Neue private PEM-Datei"
									: "Private PEM-Datei"
							}
							htmlFor="eb-private-key"
						>
							<Input
								id="eb-private-key"
								name="privateKey"
								type="file"
								accept=".pem,application/x-pem-file,text/plain"
								required
								className="pt-1"
							/>
						</Field>
						<p className="text-xs text-text-muted sm:col-span-2">
							Die Datei wird nur an Fortuna übertragen, serverseitig geprüft und
							AES-256-GCM-verschlüsselt gespeichert. Der Schlüssel wird danach
							nie angezeigt oder zum Download angeboten. Ob er zur Anwendungs-ID
							gehört, kann erst der erste API-Aufruf bestätigen.
						</p>
						<div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
							{enableBankingCredential.configured ? (
								<Button
									type="button"
									variant="ghost"
									className="text-negative"
									disabled={deleteEnableBankingCredential.isPending}
									onClick={() => {
										if (
											confirm(
												"Gespeicherten Enable-Banking-Schlüssel endgültig löschen?",
											)
										)
											deleteEnableBankingCredential.mutate(undefined);
									}}
								>
									<Trash2 /> Löschen
								</Button>
							) : (
								<span />
							)}
							<Button type="submit" disabled={uploadingKey}>
								<KeyRound />
								{enableBankingCredential.configured
									? "Ersetzen"
									: "Sicher speichern"}
							</Button>
						</div>
					</form>
				</CardBody>
			</Card>
			<Dialog open={enableBankingOpen} onOpenChange={setEnableBankingOpen}>
				<DialogContent
					title="Bank über Enable Banking verbinden"
					description="Nach der Freigabe bei der Bank öffnet sich Fortuna wieder."
				>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							// Name and country travel together; two countries can hold
							// an institution of the same name.
							const [country, ...rest] = str(
								new FormData(event.currentTarget),
								"institution",
							).split("|");
							beginEnableBankingConnection.mutate({
								institutionCountry: country,
								institutionName: rest.join("|"),
							});
						}}
						className="space-y-4"
					>
						<Field
							label="Institut"
							htmlFor="eb-institution"
							hint="Auch ausländische Institute sind verfügbar, etwa PayPal in Luxemburg."
						>
							<NativeSelect
								id="eb-institution"
								name="institution"
								required
								disabled={institutionsLoading}
							>
								<option value="">
									{institutionsLoading
										? "Institute werden geladen…"
										: "Institut auswählen"}
								</option>
								{enableBankingInstitutions.map((institution) => (
									<option
										key={`${institution.country}|${institution.name}`}
										value={`${institution.country}|${institution.name}`}
									>
										{institution.name}
										{institution.country === "DE"
											? ""
											: ` · ${institution.country}`}
									</option>
								))}
							</NativeSelect>
						</Field>
						<DialogFooter>
							<Button
								type="button"
								variant="ghost"
								onClick={() => setEnableBankingOpen(false)}
							>
								Abbrechen
							</Button>
							<Button
								type="submit"
								disabled={
									institutionsLoading || beginEnableBankingConnection.isPending
								}
							>
								Weiter zur Bank
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	);
}

function IntegrationBadge({ status }: { status: string | null }) {
	if (status === "active") return <Badge variant="positive">Verbunden</Badge>;
	if (status === "pending") return <Badge>Freigabe ausstehend</Badge>;
	if (status === "expired" || status === "error")
		return <Badge variant="negative">{SOURCE_STATUS_LABELS[status]}</Badge>;
	return <Badge>Nicht verbunden</Badge>;
}
