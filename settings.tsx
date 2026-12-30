// The Settings part: the remote Pis with how each stands (and live Tailcat <-> Tailscale switching), the form adding
// one (choosing Tailcat or Tailscale, over SSH or with a command), this Pi's embedded Tailscale node / sharing relay,
// and the computers this Pi lets in.

import { Button, CodeSnippet, CopyButton, Link, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import {
	ConfirmPopover,
	ErrorLine,
	InputRow,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { Fragment, useState } from "react";
import type { AlwaysOnKind, RelayKind, RelaySwitch, RemoteRow, TailscaleStatus } from "./contract.ts";
import { messages } from "./messages.ts";
import { PLUGIN_VERSION } from "./plugin.ts";
import { ProblemNotice } from "./problem-notice.tsx";

/** What the part reads: its registration's `read` (`web.tsx`). */
export const SETTINGS_READ = [
	"computer",
	"systemTailscale",
	"tailscale",
	"shareRelay",
	"tailscaleHttps",
	"remotes",
	"clients",
	"deletedMachines",
	"setup",
	"relaySwitch",
] as const;

type Props = ThingSettingsProps<typeof AlwaysOnKind, typeof SETTINGS_READ>;
type Held = Props["held"];
type Manage = NonNullable<Held["can"]["manage"]>;
type Parts = { readonly held: Held; readonly manage: Manage | undefined };

export function AlwaysOnSettings({ held, readOnly }: Props) {
	const manage = readOnly ? undefined : held.can.manage;
	const { t } = useMessages(messages);
	return (
		<Stack align="stretch" gap="small" data-always-on="">
			<RowNote>{t("about")}</RowNote>
			<Remotes held={held} manage={manage} />
			{manage === undefined ? null : <AddRemote held={held} manage={manage} />}
			<TailscaleSection held={held} manage={manage} />
			{held.data.clients.length === 0 ? null : <Clients held={held} manage={manage} />}
		</Stack>
	);
}

/** Whether a remote running `version` supports `relay-prepare` / `relay-commit` over its gate (`>= 0.4.0`). */
function supportsRelaySwitch(version: string | null): boolean {
	if (version === null || version.startsWith("<")) return false;
	const parts = version.split(".").map((n) => Number.parseInt(n, 10));
	const [major = 0, minor = 0] = parts;
	return major > 0 || minor >= 4;
}

function Remotes({ held, manage }: Parts) {
	const { remotes, relaySwitch, systemTailscale } = held.data;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const standing = ({ link, relay, tsMode }: RemoteRow): string => {
		const via =
			relay === "tailscale"
				? t(tsMode === "system" ? "relayViaTailscaleLocal" : "relayViaTailscaleEmbedded")
				: t("relayViaTailcat");
		const base =
			link.kind === "connected" ? t("connected", link.port) : link.kind === "failed" ? t("linkDown") : t(link.kind);
		return `${base} · ${via}`;
	};
	const machineNote = ({ shareMachine, machineLink, on }: RemoteRow): string => {
		if (!shareMachine || !on) return t("shareMachineHelp");
		if (machineLink === "connected") return t("machineShared");
		if (machineLink === "failed") return t("machineFailed");
		return t("machineConnecting");
	};
	const switching = relaySwitch.kind === "working";
	return (
		<>
			<RowHeading>{t("remotes")}</RowHeading>
			{remotes.length === 0 ? <RowNote>{t("noRemotes")}</RowNote> : null}
			{remotes.map((remote) => {
				const targetRelay: RelayKind = remote.relay === "tailscale" ? "tailcat" : "tailscale";
				const canSwitch =
					manage !== undefined &&
					remote.on &&
					remote.link.kind === "connected" &&
					supportsRelaySwitch(remote.serverVersion) &&
					!switching;
				const canMigrateToLocalTs =
					canSwitch &&
					remote.relay === "tailscale" &&
					remote.tsMode === "embedded" &&
					systemTailscale.kind === "running";
				const switchHere =
					relaySwitch.kind !== "idle" && relaySwitch.remoteId === remote.id ? relaySwitch : undefined;
				return (
					<Fragment key={remote.id}>
						<RowList>
							<ValueRow
								data={{
									"data-always-on-remote": remote.name,
									"data-link": remote.link.kind,
									"data-relay": remote.relay,
								}}
								label={remote.name}
								description={
									remote.serverVersion !== null && remote.serverVersion !== PLUGIN_VERSION
										? `${standing(remote)} · ${
												remote.serverVersion === "<0.3.0"
													? t("remoteNeedsManualUpdate")
													: t("remoteOutOfSync", remote.serverVersion)
											}`
										: standing(remote)
								}
								control={
									manage === undefined ? undefined : (
										<Stack direction="row" gap="xxSmall">
											{remote.serverVersion !== null &&
											remote.serverVersion !== PLUGIN_VERSION &&
											remote.serverVersion !== "<0.3.0" ? (
												<Button
													hierarchy="secondary"
													pending={action.pending}
													onClick={() =>
														void action.run((ctx) => manage.updateRemote({ id: remote.id }, ctx))
													}
												>
													{t("updateRemote")}
												</Button>
											) : null}
											{canMigrateToLocalTs ? (
												<Button
													hierarchy="secondary"
													pending={action.pending}
													onClick={() =>
														void action.run((ctx) =>
															manage.switchRemoteRelay({ id: remote.id, relay: "tailscale" }, ctx),
														)
													}
												>
													{t("useLocalTailscale")}
												</Button>
											) : null}
											{canSwitch ? (
												<Button
													hierarchy="secondary"
													pending={action.pending}
													onClick={() =>
														void action.run((ctx) =>
															manage.switchRemoteRelay({ id: remote.id, relay: targetRelay }, ctx),
														)
													}
												>
													{t(targetRelay === "tailscale" ? "switchToTailscale" : "switchToTailcat")}
												</Button>
											) : null}
											<Button
												hierarchy="secondary"
												pending={action.pending}
												onClick={() =>
													void action.run((ctx) => manage.setOn({ id: remote.id, on: !remote.on }, ctx))
												}
											>
												{t(remote.on ? "disconnect" : "connect")}
											</Button>
											<ConfirmPopover
												trigger={<Button hierarchy="secondary">{t("remove")}</Button>}
												title={t("removeTitle", remote.name)}
												text={t("removeText")}
												act={t("remove")}
												onConfirm={async (ctx) => {
													await manage.remove({ id: remote.id }, ctx);
												}}
											/>
										</Stack>
									)
								}
							/>
							{remote.relay === "tailscale" && remote.httpsUrl !== null ? (
								<ValueRow
									label={t("directHttps")}
									description={
										<Link href={remote.httpsUrl} rel="noopener noreferrer" target="_blank">
											{remote.httpsUrl}
										</Link>
									}
									control={<CopyButton value={remote.httpsUrl} aria-label={t("copyUrl")} />}
								/>
							) : null}
							{switchHere === undefined ? null : (
								<SwitchStatusRow relaySwitch={switchHere} manage={manage} held={held} />
							)}
							<SwitchRow
								checked={remote.shareMachine}
								description={machineNote(remote)}
								disabled={action.pending}
								label={t("shareMachine")}
								onChange={
									manage === undefined
										? undefined
										: (share) =>
												void action.run((ctx) => manage.setShareMachine({ id: remote.id, share }, ctx))
								}
							/>
						</RowList>
						{remote.link.kind === "unreachable" || remote.link.kind === "failed" ? (
							<ProblemNotice problem={remote.link.problem} />
						) : null}
						{switchHere?.kind === "failed" ? <ProblemNotice problem={switchHere.problem} /> : null}
					</Fragment>
				);
			})}
			<ErrorLine text={action.error} />
		</>
	);
}

function SwitchStatusRow({
	relaySwitch,
	manage,
	held,
}: {
	readonly relaySwitch: Exclude<RelaySwitch, { kind: "idle" }>;
	readonly manage: Manage | undefined;
	readonly held: Held;
}) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	const cancelBtn =
		manage === undefined ? null : (
			<Button hierarchy="secondary" onClick={() => void action.run((ctx) => manage.cancelSwitch({}, ctx))}>
				{t(relaySwitch.kind === "failed" ? "close" : "cancel")}
			</Button>
		);
	if (relaySwitch.kind === "failed") {
		return (
			<ValueRow
				label={t(relaySwitch.target === "tailscale" ? "switchToTailscale" : "switchToTailcat")}
				control={cancelBtn}
			/>
		);
	}
	const relayName = t(relaySwitch.target === "tailscale" ? "relayTailscale" : "relayTailcat");
	const text =
		relaySwitch.phase === "preparing-local"
			? t("switchPreparingLocal", relayName)
			: relaySwitch.phase === "needs-local-login"
				? t("switchNeedsLocalLogin")
				: relaySwitch.phase === "preparing-remote"
					? t("switchPreparingRemote", relaySwitch.remoteName, relayName)
					: relaySwitch.phase === "needs-remote-login"
						? t("switchNeedsRemoteLogin", relaySwitch.remoteName)
						: relaySwitch.phase === "verifying"
							? t("switchVerifying", relaySwitch.remoteName, relayName)
							: t("switchCommitting", relaySwitch.remoteName);
	return (
		<ValueRow
			label={text}
			description={
				relaySwitch.authUrl === null ? undefined : (
					<Stack direction="row" gap="xxSmall">
						<Link href={relaySwitch.authUrl} rel="noopener noreferrer" target="_blank">
							{t("openLogin")}
						</Link>
						<CopyButton value={relaySwitch.authUrl} aria-label={t("copyLogin")} />
					</Stack>
				)
			}
			control={cancelBtn}
		/>
	);
}

function AddRemote({ held, manage }: { readonly held: Held; readonly manage: Manage }) {
	const { computer, systemTailscale, tailscale } = held.data;
	const [relay, setRelay] = useState<RelayKind>("tailcat");
	const [how, setHow] = useState<"ssh" | "command">("ssh");
	const action = useAction(held);
	const { t } = useMessages(messages);

	const usingLocalTs = relay === "tailscale" && systemTailscale.kind === "running";
	const ready =
		relay === "tailcat"
			? computer.kind === "ready"
			: usingLocalTs || (tailscale.kind === "running" && tailscale.command !== "");
	const command =
		relay === "tailcat"
			? computer.kind === "ready"
				? computer.command
				: ""
			: usingLocalTs
				? systemTailscale.command
				: tailscale.kind === "running"
					? tailscale.command
					: "";

	return (
		<>
			<RowHeading>{t("add")}</RowHeading>
			<SegmentedControl.Root
				aria-label={t("relay")}
				value={[relay]}
				onValueChange={([next]) => {
					if (next === "tailcat" || next === "tailscale") setRelay(next);
				}}
			>
				<SegmentedControl.Item value="tailcat">{t("relayTailcat")}</SegmentedControl.Item>
				<SegmentedControl.Item value="tailscale">{t("relayTailscale")}</SegmentedControl.Item>
			</SegmentedControl.Root>

			{relay === "tailcat" && computer.kind === "starting" ? <RowNote>{t("notReady")}</RowNote> : null}
			{relay === "tailcat" && computer.kind === "failed" ? <ProblemNotice problem={computer.problem} /> : null}

			{usingLocalTs ? (
				<RowNote>
					{t("localTsReady", systemTailscale.dnsName ?? systemTailscale.hostname, systemTailscale.ipv4 ?? "—")}
				</RowNote>
			) : null}
			{relay === "tailscale" && !ready ? (
				<TailscaleGate
					tailscale={tailscale}
					pending={action.pending}
					onStart={() => void action.run((ctx) => manage.startTailscale({}, ctx))}
					onRecheck={() => void action.run((ctx) => manage.refreshLocalTailscale({}, ctx))}
				/>
			) : null}

			{ready ? (
				<>
					<SegmentedControl.Root
						aria-label={t("how")}
						value={[how]}
						onValueChange={([next]) => {
							if (next === "ssh" || next === "command") setHow(next);
						}}
					>
						<SegmentedControl.Item value="ssh">{t("overSsh")}</SegmentedControl.Item>
						<SegmentedControl.Item value="command">{t("withCommand")}</SegmentedControl.Item>
					</SegmentedControl.Root>
					{how === "ssh" ? (
						<OverSsh held={held} manage={manage} relay={relay} />
					) : (
						<WithCommand held={held} manage={manage} command={command} relay={relay} />
					)}
				</>
			) : null}
			<ErrorLine text={action.error} />
		</>
	);
}

function TailscaleGate({
	tailscale,
	pending,
	onStart,
	onRecheck,
}: {
	readonly tailscale: TailscaleStatus;
	readonly pending: boolean;
	readonly onStart: () => void;
	readonly onRecheck: () => void;
}) {
	const { t } = useMessages(messages);
	if (tailscale.kind === "off") {
		return (
			<Stack align="stretch" gap="xSmall">
				<RowNote>{t("tsSignInFirst")}</RowNote>
				<Stack direction="row" gap="xSmall">
					<Button pending={pending} onClick={onStart}>
						{t("tsStart")}
					</Button>
					<Button hierarchy="secondary" pending={pending} onClick={onRecheck}>
						{t("recheckLocalTs")}
					</Button>
				</Stack>
			</Stack>
		);
	}
	if (tailscale.kind === "starting") return <RowNote>{t("tsStarting")}</RowNote>;
	if (tailscale.kind === "failed") {
		return (
			<Stack align="stretch" gap="xSmall">
				<ProblemNotice problem={tailscale.problem} />
				<Stack direction="row" gap="xSmall">
					<Button hierarchy="secondary" pending={pending} onClick={onStart}>
						{t("tsStart")}
					</Button>
					<Button hierarchy="secondary" pending={pending} onClick={onRecheck}>
						{t("recheckLocalTs")}
					</Button>
				</Stack>
			</Stack>
		);
	}
	if (tailscale.kind === "needsLogin") {
		return (
			<Stack align="stretch" gap="xSmall">
				<RowNote>{t("tsNeedsLogin", tailscale.hostname)}</RowNote>
				{tailscale.authUrl === null ? (
					<RowNote>{t("tsWaitingUrl")}</RowNote>
				) : (
					<Stack direction="row" gap="xSmall">
						<Link href={tailscale.authUrl} rel="noopener noreferrer" target="_blank">
							{t("openLogin")}
						</Link>
						<CopyButton value={tailscale.authUrl} aria-label={t("copyLogin")} />
					</Stack>
				)}
			</Stack>
		);
	}
	return null;
}

function TailscaleSection({ held, manage }: Parts) {
	const { tailscale, shareRelay, tailscaleHttps, clients } = held.data;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const showSection = clients.length > 0 || shareRelay === "tailscale" || tailscale.kind !== "off";
	if (!showSection) return null;

	const description =
		tailscale.kind === "off"
			? t("tsOff")
			: tailscale.kind === "starting"
				? t("tsStarting")
				: tailscale.kind === "failed"
					? t("tsFailed")
					: tailscale.kind === "needsLogin"
						? t("tsNeedsLogin", tailscale.hostname)
						: t("tsConnected", tailscale.dnsName ?? tailscale.hostname, tailscale.ipv4 ?? "—");

	return (
		<>
			<RowHeading>{t("tsSection")}</RowHeading>
			<RowNote>{t("tsSectionHelp")}</RowNote>
			<RowList>
				<ValueRow
					label={t("relayTailscale")}
					description={description}
					control={
						manage === undefined ? undefined : tailscale.kind === "off" || tailscale.kind === "failed" ? (
							<Button
								hierarchy="secondary"
								pending={action.pending}
								onClick={() => void action.run((ctx) => manage.startTailscale({}, ctx))}
							>
								{t("tsStart")}
							</Button>
						) : (
							<ConfirmPopover
								trigger={<Button hierarchy="secondary">{t("tsLogout")}</Button>}
								title={t("tsLogoutTitle")}
								text={t("tsLogoutText")}
								act={t("tsLogout")}
								onConfirm={async (ctx) => {
									await manage.logoutTailscale({}, ctx);
								}}
							/>
						)
					}
				/>
				{tailscale.kind === "needsLogin" && tailscale.authUrl !== null ? (
					<ValueRow
						label={t("openLogin")}
						description={
							<Link href={tailscale.authUrl} rel="noopener noreferrer" target="_blank">
								{tailscale.authUrl}
							</Link>
						}
						control={<CopyButton value={tailscale.authUrl} aria-label={t("copyLogin")} />}
					/>
				) : null}
				{shareRelay === "tailscale" ? (
					<SwitchRow
						checked={tailscaleHttps}
						description={t("tsHttpsHelp")}
						disabled={action.pending}
						label={t("tsHttpsLabel")}
						onChange={
							manage === undefined
								? undefined
								: (enabled) => void action.run((ctx) => manage.setTailscaleHttps({ enabled }, ctx))
						}
					/>
				) : null}
				{tailscaleHttps && tailscale.kind === "running" && tailscale.httpsUrl !== null ? (
					<ValueRow
						label={t("directHttps")}
						description={
							<Link href={tailscale.httpsUrl} rel="noopener noreferrer" target="_blank">
								{tailscale.httpsUrl}
							</Link>
						}
						control={<CopyButton value={tailscale.httpsUrl} aria-label={t("copyUrl")} />}
					/>
				) : null}
			</RowList>
			{tailscale.kind === "failed" ? <ProblemNotice problem={tailscale.problem} /> : null}
			{tailscale.kind === "running" && tailscale.httpsNote !== null ? (
				<ProblemNotice problem={tailscale.httpsNote} />
			) : null}
			{manage !== undefined ? (
				<>
					<RowHeading>{t("shareRelayHeading")}</RowHeading>
					<RowNote>{t("shareRelayHelp")}</RowNote>
					<SegmentedControl.Root
						aria-label={t("shareRelayHeading")}
						value={[shareRelay]}
						onValueChange={([next]) => {
							if (next === "tailcat" || next === "tailscale") {
								void action.run((ctx) => manage.setShareRelay({ relay: next }, ctx));
							}
						}}
					>
						<SegmentedControl.Item value="tailcat">{t("relayTailcat")}</SegmentedControl.Item>
						<SegmentedControl.Item value="tailscale">{t("relayTailscale")}</SegmentedControl.Item>
					</SegmentedControl.Root>
				</>
			) : null}
			<ErrorLine text={action.error} />
		</>
	);
}

function OverSsh({ held, manage, relay }: { readonly held: Held; readonly manage: Manage; readonly relay: RelayKind }) {
	const { setup } = held.data;
	const action = useAction(held);
	const [target, setTarget] = useState("");
	const { t } = useMessages(messages);
	const look = () => {
		if (target.trim() !== "") void action.run((ctx) => manage.look({ target: target.trim() }, ctx));
	};
	const cancel = (label: "cancel" | "close") => (
		<Button hierarchy="secondary" onClick={() => void action.run((ctx) => manage.cancelSetup({}, ctx))}>
			{t(label)}
		</Button>
	);
	return (
		<Stack align="stretch" gap="small" data-always-on-setup={setup.kind}>
			{setup.kind === "idle" || setup.kind === "failed" ? (
				<>
					<RowNote>{t("sshHelp")}</RowNote>
					<RowList>
						<InputRow
							label={t("target")}
							placeholder="user@host"
							value={target}
							onChange={setTarget}
							onSubmit={look}
							end={
								<Button
									hierarchy="secondary"
									disabled={target.trim() === ""}
									pending={action.pending}
									onClick={look}
								>
									{t("look")}
								</Button>
							}
						/>
					</RowList>
				</>
			) : null}
			{setup.kind === "looking" ? <RowNote end={cancel("cancel")}>{t("looking", setup.target)}</RowNote> : null}
			{setup.kind === "unknownHost" ? (
				<>
					{setup.match === "changed" ? (
						<ProblemNotice
							problem={{
								message: messages.message(
									"keyChanged",
									setup.trusted.join(", "),
									setup.fingerprints.join(", "),
								),
								details: "",
							}}
						/>
					) : (
						<>
							<RowNote>{t(setup.match === "known" ? "keyKnown" : "keyNew", setup.target)}</RowNote>
							<CodeSnippet>{setup.fingerprints.join("\n")}</CodeSnippet>
						</>
					)}
					<Stack direction="row" gap="xSmall">
						<Button
							hierarchy={setup.match === "changed" ? "secondary" : "primary"}
							semantic={setup.match === "changed" ? "negative" : undefined}
							pending={action.pending}
							onClick={() => void action.run((ctx) => manage.trustHost({}, ctx))}
						>
							{t(setup.match === "changed" ? "trustNew" : "trust")}
						</Button>
						{cancel("cancel")}
					</Stack>
				</>
			) : null}
			{setup.kind === "choose" ? (
				<Choose
					key={setup.target}
					held={held}
					manage={manage}
					setup={setup}
					relay={relay}
					cancel={cancel("cancel")}
				/>
			) : null}
			{setup.kind === "running" ? (
				<>
					<RowNote end={cancel("cancel")}>{t("running", setup.target)}</RowNote>
					{setup.authUrl === undefined ? null : (
						<RowList>
							<ValueRow
								label={t("setupNeedsRemoteLogin", setup.target)}
								description={
									<Link href={setup.authUrl} rel="noopener noreferrer" target="_blank">
										{setup.authUrl}
									</Link>
								}
								control={<CopyButton value={setup.authUrl} aria-label={t("copyLogin")} />}
							/>
						</RowList>
					)}
					{setup.lines.length === 0 ? null : <CodeSnippet>{setup.lines.join("\n")}</CodeSnippet>}
				</>
			) : null}
			{setup.kind === "failed" ? (
				<>
					<ProblemNotice problem={setup.problem} />
					{setup.lines.length === 0 ? null : <CodeSnippet>{setup.lines.join("\n")}</CodeSnippet>}
				</>
			) : null}
			{setup.kind === "done" ? <RowNote end={cancel("close")}>{t("done", setup.name)}</RowNote> : null}
			<ErrorLine text={action.error} />
		</Stack>
	);
}

type ChooseProps = {
	readonly held: Held;
	readonly manage: Manage;
	readonly setup: Extract<Held["data"]["setup"], { kind: "choose" }>;
	readonly relay: RelayKind;
	readonly cancel: React.ReactNode;
};

function Choose({ held, manage, setup, relay, cancel }: ChooseProps) {
	const { target, installed, pis } = setup;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const [pi, setPi] = useState((pis.find(({ running }) => running) ?? pis[0])?.name ?? "default");
	const options = pis.map((each) => {
		if (!each.running) return { value: each.name, label: t("piStopped", each.name) };
		const portStr = String(each.port ?? "?");
		if (each.tailscaleProvisioned) {
			const extra = each.tailscaleHost
				? t("piPluginTailscaleReady", each.tailscaleHost)
				: t("piPluginTailscaleProvisioned");
			return { value: each.name, label: t("piRunningWithPlugin", each.name, portStr, extra) };
		}
		if (each.pluginVersion !== undefined) {
			return { value: each.name, label: t("piRunningWithPlugin", each.name, portStr, t("piPluginRunning")) };
		}
		return { value: each.name, label: t("piRunning", each.name, portStr) };
	});
	// A Pi of its own beside those there.
	const fresh = ["default", "always-on"].find((name) => pis.every((each) => each.name !== name));
	if (fresh !== undefined) options.push({ value: fresh, label: t("newPi", fresh) });
	const picked = pis.find((each) => each.name === pi);
	const existingTailscale = relay === "tailscale" && picked?.tailscaleProvisioned === true;
	const existingPlugin = picked?.pluginVersion !== undefined;
	return (
		<>
			<RowNote>
				{!installed
					? t("notInstalled", target)
					: existingTailscale
						? t("chooseExistingTailscale", picked?.tailscaleHost ?? "Tailscale")
						: existingPlugin
							? t("chooseExistingPlugin")
							: t("chooseHelp", target)}
			</RowNote>
			{installed ? (
				<RowList>
					<PickRow label={t("pi")} options={options} value={pi} onPick={setPi} presentation="dropdown" />
				</RowList>
			) : null}
			<Stack direction="row" gap="xSmall">
				<Button
					pending={action.pending}
					onClick={() => void action.run((ctx) => manage.install({ pi, relay }, ctx))}
				>
					{t(existingPlugin ? "connectExisting" : "setUp")}
				</Button>
				{cancel}
			</Stack>
			<ErrorLine text={action.error} />
		</>
	);
}

function WithCommand({
	held,
	manage,
	command,
	relay,
}: {
	readonly held: Held;
	readonly manage: Manage;
	readonly command: string;
	readonly relay: RelayKind;
}) {
	const action = useAction(held);
	const [code, setCode] = useState("");
	const { t } = useMessages(messages);
	const pair = async () => {
		if (code.trim() === "") return;
		const result = await action.run((ctx) => manage.pair({ code: code.trim() }, ctx));
		if (result.kind === "done") setCode("");
	};
	return (
		<Stack align="stretch" gap="small">
			<RowNote>{t(relay === "tailscale" ? "commandHelpTailscale" : "commandHelp")}</RowNote>
			<CodeSnippet variant="line" actions={<CopyButton value={command} aria-label={t("copy")} />}>
				{command}
			</CodeSnippet>
			<RowList>
				<InputRow
					secret
					label={t("code")}
					description={t("codeHelp")}
					value={code}
					onChange={setCode}
					onSubmit={() => void pair()}
					end={
						<Button
							hierarchy="secondary"
							disabled={code.trim() === ""}
							pending={action.pending}
							onClick={() => void pair()}
						>
							{t("pair")}
						</Button>
					}
				/>
			</RowList>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

function Clients({ held, manage }: Parts) {
	const { t } = useMessages(messages);
	const { clients, deletedMachines } = held.data;
	return (
		<>
			<RowHeading>{t("clients")}</RowHeading>
			<RowList>
				{clients.map((client) => (
					<ClientRow
						key={client.key}
						client={client}
						deleted={deletedMachines.includes(client.key)}
						manage={manage}
					/>
				))}
			</RowList>
		</>
	);
}

/** A computer let in: its machine added back when it was `deleted` by hand, as the Radius plugin's row, and Revoke. */
function ClientRow({
	client: { key, name, online },
	deleted,
	manage,
}: {
	readonly client: Held["data"]["clients"][number];
	readonly deleted: boolean;
	readonly manage: Manage | undefined;
}) {
	const { t } = useMessages(messages);
	// End the action's visit when the sync takes Add away, including any refusal still on its way.
	const add = deleted ? manage : undefined;
	const adding = useAction(add);
	const state = `${t(online ? "clientOnline" : "clientOffline")} · ${key.slice(0, 20)}…`;
	return (
		<>
			<ValueRow
				label={name}
				description={deleted ? `${state} · ${t("deletedByHand")}` : state}
				control={
					manage === undefined ? undefined : (
						<Stack direction="row" gap="xxSmall">
							{add === undefined ? null : (
								<Button
									data-always-on-add=""
									hierarchy="secondary"
									pending={adding.pending}
									onClick={() => adding.run((ctx) => add.addMachine({ key }, ctx))}
								>
									{t("addBack")}
								</Button>
							)}
							<ConfirmPopover
								trigger={<Button hierarchy="secondary">{t("revoke")}</Button>}
								title={t("revokeTitle", name)}
								text={t("revokeText")}
								act={t("revoke")}
								onConfirm={async (ctx) => {
									await manage.revoke({ key }, ctx);
								}}
							/>
						</Stack>
					)
				}
			/>
			{adding.error === undefined ? null : (
				<li>
					<ErrorLine text={adding.error} />
				</li>
			)}
		</>
	);
}
