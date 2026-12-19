import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	ArrowRight,
	Check,
	ChevronDown,
	Landmark,
	RotateCcw,
} from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { CategoryReviewDialog } from "@/components/category-review";
import { LiquidityFlow } from "@/components/charts/liquidity-flow";
import { InvestDialog } from "@/components/investment-advice";
import { ReservePot } from "@/components/reserve-pot";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import type {
	DeskAction,
	DeskFiled,
	DeskTask,
	DeskToday,
} from "@/domain/desk-contract";
import { Money, useFormat } from "@/lib/format";
import { reportError, useInvalidateAll } from "@/lib/forms";
import { hrefLink } from "@/lib/href-link";
import { useObservationReads } from "@/lib/observation-reads";
import { orpc } from "@/lib/orpc";

/* ── Filed ────────────────────────────────────────────────────────────────── */

/**
 * Hr. Körner files what repeats the owner's own decisions when the desk
 * opens, once per visit, and reports it here with an undo.
 */
export function FiledNote() {
	const invalidate = useInvalidateAll();
	const [filed, setFiled] = useState<DeskFiled | null>(null);
	const started = useRef(false);
	const fileCertain = useMutation(
		orpc.desk.fileCertain.mutationOptions({
			onSuccess: async (result) => {
				setFiled(result);
				if (result.count > 0) await invalidate();
			},
			// Silent on failure: nothing was filed, and the bookings stay in the
			// review where the owner can still clear them.
		}),
	);
	const unfile = useMutation(
		orpc.desk.unfile.mutationOptions({
			onSuccess: async (result) => {
				setFiled(null);
				await invalidate();
				toast.success(
					result.cleared === 1
						? "1 Buchung ist wieder offen"
						: `${result.cleared} Buchungen sind wieder offen`,
				);
			},
			onError: reportError,
		}),
	);
	const { mutate } = fileCertain;
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		mutate(undefined);
	}, [mutate]);

	if (!filed || filed.count === 0) return null;
	return (
		<div className="flex flex-wrap items-start gap-x-3 gap-y-1 px-1 text-sm text-text-secondary">
			<Check className="mt-0.5 size-4 shrink-0 text-positive" />
			<details className="min-w-0 flex-1">
				<summary className="cursor-pointer break-words">
					Hr. Körner hat{" "}
					{filed.count === 1 ? "1 Buchung" : `${filed.count} Buchungen`}{" "}
					abgelegt.
				</summary>
				{filed.summary.length ? (
					<ul className="mt-1.5 space-y-0.5 text-xs text-text-muted">
						{filed.summary.map((line) => (
							<li key={line} className="break-words">
								{line}
							</li>
						))}
					</ul>
				) : null}
			</details>
			<Button
				variant="ghost"
				size="sm"
				disabled={unfile.isPending}
				onClick={() => unfile.mutate({ transactionIds: filed.transactionIds })}
			>
				<RotateCcw /> Rückgängig
			</Button>
		</div>
	);
}

/* Decisions */

const SEVERITY_BADGE = {
	urgent: { label: "Dringend", variant: "negative" },
	review: { label: "Prüfen", variant: "warning" },
	info: null,
} as const;

function actionLabel(action: DeskAction): string {
	switch (action.kind) {
		case "review_bookings":
			return "Durchsehen";
		case "open":
			return "Öffnen";
		case "observation":
			return "Absichtlich";
	}
}

type Opened = { kind: "review" } | { kind: "invest" };

/**
 * The investment opportunity opens from the liquidity card, outside the
 * decision list.
 */
export function DeskSections({
	today,
	children,
}: {
	today: DeskToday;
	children?: React.ReactNode;
}) {
	const [opened, setOpened] = useState<Opened | null>(null);
	const tasks = today.tasks;
	const visibleObservationIds = useMemo(
		() =>
			tasks.flatMap((task) =>
				task.action.kind === "observation" ? [task.action.observationId] : [],
			),
		[tasks],
	);
	useObservationReads(visibleObservationIds);

	function open(task: DeskTask) {
		if (task.action.kind === "review_bookings") setOpened({ kind: "review" });
	}

	return (
		<>
			<TodayCard tasks={tasks} currency={today.baseCurrency} onOpen={open} />
			{today.filing.pending + today.filing.automatic > 0 ? (
				<Link
					to="/transactions"
					className="block px-1 text-sm text-text-secondary hover:underline"
				>
					Ohne Kategorie:{" "}
					{[
						today.filing.automatic
							? `${today.filing.automatic} in automatischer Prüfung`
							: null,
						today.filing.pending ? `${today.filing.pending} vorgemerkt` : null,
					]
						.filter(Boolean)
						.join(", ")}
					. Alle Umsätze ansehen
				</Link>
			) : null}
			{children}
			<LiquidityCard
				today={today}
				onInvest={
					today.investmentOpportunity
						? () => setOpened({ kind: "invest" })
						: null
				}
			/>
			{opened?.kind === "review" ? (
				<Suspense fallback={<LoadingDialog title="Buchungen zuordnen" />}>
					<CategoryReviewDialog
						decisions
						open
						onOpenChange={(value) => !value && setOpened(null)}
					/>
				</Suspense>
			) : null}
			{opened?.kind === "invest" ? (
				<InvestDialog onClose={() => setOpened(null)} />
			) : null}
		</>
	);
}

function TodayCard({
	tasks,
	currency,
	onOpen,
}: {
	tasks: DeskTask[];
	currency: string;
	onOpen: (task: DeskTask) => void;
}) {
	return (
		<Card>
			<CardHeader
				title="Braucht Ihre Entscheidung"
				action={
					<Link to="/hr-koerner" className="text-xs text-brand hover:underline">
						Hinweise und Entscheidungen
					</Link>
				}
			/>
			{tasks.length === 0 ? (
				<CardBody>
					<p className="text-sm text-text-secondary">
						Aktuell ist nichts zu entscheiden.
					</p>
				</CardBody>
			) : (
				<ul className="divide-y divide-border border-t border-border">
					{tasks.map((task) => (
						<TaskRow
							key={task.key}
							task={task}
							currency={currency}
							onOpen={() => onOpen(task)}
						/>
					))}
				</ul>
			)}
		</Card>
	);
}

function TaskRow({
	task,
	currency,
	onOpen,
}: {
	task: DeskTask;
	currency: string;
	onOpen: () => void;
}) {
	const badge = SEVERITY_BADGE[task.severity];
	return (
		// On a phone: text and amount on top, the one action full width below,
		// where the thumb is. From `sm` up it is one row again.
		<li className="px-4 py-3 sm:flex sm:flex-wrap sm:items-center sm:gap-x-4 sm:gap-y-2">
			<div className="flex min-w-0 flex-1 items-start gap-3 sm:basis-64 sm:items-center">
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<p className="break-words text-sm font-medium text-text">
							{task.title}
						</p>
						{badge ? (
							<Badge variant={badge.variant}>{badge.label}</Badge>
						) : null}
					</div>
					<p className="mt-0.5 break-words text-xs text-text-secondary">
						{task.detail}
					</p>
				</div>
				{task.amountMinor !== null ? (
					<Money
						amountMinor={task.amountMinor}
						currency={currency}
						className="shrink-0 text-sm"
					/>
				) : null}
			</div>
			<div className="mt-2.5 sm:mt-0 max-sm:[&>*]:w-full">
				<TaskAction task={task} onOpen={onOpen} />
			</div>
		</li>
	);
}

function TaskAction({ task, onOpen }: { task: DeskTask; onOpen: () => void }) {
	const action = task.action;
	if (action.kind === "observation")
		return <ObservationActions id={action.observationId} />;
	if (action.kind === "open")
		return (
			<Button asChild variant="outline" size="sm">
				<Link {...hrefLink(action.href)}>
					{actionLabel(action)} <ArrowRight />
				</Link>
			</Button>
		);

	return (
		<Button
			variant={task.severity === "info" ? "outline" : "default"}
			size="sm"
			onClick={onOpen}
		>
			{actionLabel(action)}
		</Button>
	);
}

function ObservationActions({ id }: { id: string }) {
	const invalidate = useInvalidateAll();
	const update = useMutation(
		orpc.hrKoerner.updateObservation.mutationOptions({
			onSuccess: async () => {
				await invalidate();
				toast.success("Hinweis aktualisiert");
			},
			onError: reportError,
		}),
	);
	// Three equal-weight buttons wrapped into two lines on a phone for every
	// observation; one trigger keeps the row calm and the choices explained.
	return (
		<Menu>
			<MenuTrigger asChild>
				<Button variant="outline" size="sm" disabled={update.isPending}>
					Entscheiden <ChevronDown />
				</Button>
			</MenuTrigger>
			<MenuContent>
				<MenuItem onSelect={() => update.mutate({ id, status: "intentional" })}>
					Absichtlich
					<span className="text-xs text-text-muted">
						So gewollt, nicht mehr melden
					</span>
				</MenuItem>
				<MenuItem
					onSelect={() =>
						update.mutate({
							id,
							status: "snoozed",
							snoozedUntil: new Date(Date.now() + 7 * 86_400_000),
						})
					}
				>
					7 Tage pausieren
					<span className="text-xs text-text-muted">
						Danach wieder vorlegen
					</span>
				</MenuItem>
				<MenuItem onSelect={() => update.mutate({ id, status: "dismissed" })}>
					Ausblenden
					<span className="text-xs text-text-muted">
						Diesen Hinweis verwerfen
					</span>
				</MenuItem>
			</MenuContent>
		</Menu>
	);
}

function LoadingDialog({ title }: { title: string }) {
	return (
		<Dialog open>
			<DialogContent title={title} className="max-w-md">
				<p className="text-sm text-text-muted">Lade …</p>
			</DialogContent>
		</Dialog>
	);
}

/* ── Wie flüssig ist das Vermögen ─────────────────────────────────────────── */

function LiquidityCard({
	today,
	onInvest,
}: {
	today: DeskToday;
	onInvest: (() => void) | null;
}) {
	const { liquidity } = today;
	const currency = liquidity.baseCurrency;
	return (
		<Card>
			<CardHeader title="Wie flüssig ist das Vermögen" />
			<CardBody className="space-y-4">
				<LiquidityFlow liquidity={liquidity} />
				{today.reservePot ? (
					<ReservePot
						pot={today.reservePot}
						currency={currency}
						className="border-t border-border pt-3"
					/>
				) : null}
				{onInvest && today.investmentOpportunity ? (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border pt-3 text-sm text-text-secondary max-sm:[&>button]:w-full">
						<Landmark className="size-4 shrink-0 text-brand" />
						<p className="min-w-0 flex-1 basis-64 break-words">
							Für eine Anlage verfügbar:{" "}
							<Money
								amountMinor={
									today.investmentOpportunity.bankMinor +
									today.investmentOpportunity.brokerMinor
								}
								currency={currency}
							/>
							.
						</p>
						{onInvest ? (
							<Button size="sm" variant="outline" onClick={onInvest}>
								Anlegen
							</Button>
						) : null}
					</div>
				) : null}
			</CardBody>
		</Card>
	);
}

export function OfflineFilings() {
	const { data: rows } = useQuery({
		...orpc.desk.pendingFilings.queryOptions(),
		refetchInterval: 60000,
	});
	const f = useFormat();
	const invalidate = useInvalidateAll();
	const options = {
		onSuccess: async () => {
			await invalidate();
		},
		onError: reportError,
	};
	const accept = useMutation(orpc.desk.acceptFilings.mutationOptions(options));
	const undo = useMutation(orpc.desk.unfile.mutationOptions(options));
	if (!rows?.length) return null;
	const transactionIds = rows.map((row) => row.id);
	const busy = undo.isPending || accept.isPending;
	return (
		<Card>
			<CardBody className="space-y-2 text-sm">
				<details>
					<summary className="cursor-pointer wrap-anywhere pointer-coarse:min-h-11">
						Hr. Körner hat im Hintergrund{" "}
						{rows.length === 1 ? "eine Buchung" : `${rows.length} Buchungen`}{" "}
						abgelegt.
					</summary>
					<ul className="divide-y divide-border">
						{rows.map((row) => (
							<li
								key={row.id}
								className="flex flex-wrap items-center justify-between gap-2 py-2"
							>
								<div className="min-w-0 wrap-anywhere">
									{f.date(row.date)} {row.description}
									<br />
									{row.category}{" "}
									<Money
										amountMinor={row.amountMinor}
										currency={row.currency}
									/>
								</div>
								<Button
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={() => undo.mutate({ transactionIds: [row.id] })}
								>
									Rückgängig
								</Button>
							</li>
						))}
					</ul>
				</details>
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						disabled={busy}
						onClick={() => accept.mutate({ transactionIds })}
					>
						Gesehen
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						onClick={() => undo.mutate({ transactionIds })}
					>
						Alle angezeigten rückgängig machen
					</Button>
				</div>
			</CardBody>
		</Card>
	);
}
