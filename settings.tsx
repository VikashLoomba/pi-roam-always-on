// The Settings part: the remote Pis with how each stands, the form adding one (over SSH, or with a command and the code
// it prints), and the computers this Pi lets in.

import { Button, CodeSnippet, CopyButton, SegmentedControl, Stack } from "@earendil-works/elanor-react";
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
import { useState } from "react";
import type { AlwaysOnKind, RemoteRow } from "./contract.ts";
import { messages } from "./messages.ts";
import { PLUGIN_VERSION } from "./plugin.ts";

/** What the part reads: its registration's `read` (`web.tsx`). */
export const SETTINGS_READ = ["computer", "remotes", "clients", "setup"] as const;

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
			{held.data.clients.length === 0 ? null : <Clients held={held} manage={manage} />}
		</Stack>
	);
}

function Remotes({ held, manage }: Parts) {
	const { remotes } = held.data;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const standing = ({ link }: RemoteRow): string => {
		if (link.kind === "connected") return t("connected", link.port);
		if (link.kind === "unreachable") return t("unreachable", link.problem);
		if (link.kind === "failed") return link.problem;
		return t(link.kind);
	};
	const machineNote = ({ shareMachine, machineLink, on }: RemoteRow): string => {
		if (!shareMachine || !on) return t("shareMachineHelp");
		if (machineLink === "connected") return t("machineShared");
		if (machineLink === "failed") return t("machineFailed");
		return t("machineConnecting");
	};
	return (
		<>
			<RowHeading>{t("remotes")}</RowHeading>
			{remotes.length === 0 ? <RowNote>{t("noRemotes")}</RowNote> : null}
			{remotes.map((remote) => (
				<RowList key={remote.id}>
					<ValueRow
						data={{ "data-always-on-remote": remote.name, "data-link": remote.link.kind }}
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
											onClick={() => void action.run((ctx) => manage.updateRemote({ id: remote.id }, ctx))}
										>
											{t("updateRemote")}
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
					<SwitchRow
						checked={remote.shareMachine}
						description={machineNote(remote)}
						disabled={action.pending}
						label={t("shareMachine")}
						onChange={
							manage === undefined
								? undefined
								: (share) => void action.run((ctx) => manage.setShareMachine({ id: remote.id, share }, ctx))
						}
					/>
				</RowList>
			))}
			<ErrorLine text={action.error} />
		</>
	);
}

function AddRemote({ held, manage }: { readonly held: Held; readonly manage: Manage }) {
	const { computer } = held.data;
	const [how, setHow] = useState<"ssh" | "command">("ssh");
	const { t } = useMessages(messages);
	return (
		<>
			<RowHeading>{t("add")}</RowHeading>
			{computer.kind === "starting" ? <RowNote>{t("notReady")}</RowNote> : null}
			{computer.kind === "failed" ? <ErrorLine text={computer.problem} /> : null}
			{computer.kind === "ready" ? (
				<>
					<SegmentedControl.Root
						aria-label={t("how")}
						value={[how]}
						onValueChange={([next]) => {
							if (next !== undefined) setHow(next);
						}}
					>
						<SegmentedControl.Item value="ssh">{t("overSsh")}</SegmentedControl.Item>
						<SegmentedControl.Item value="command">{t("withCommand")}</SegmentedControl.Item>
					</SegmentedControl.Root>
					{how === "ssh" ? (
						<OverSsh held={held} manage={manage} />
					) : (
						<WithCommand held={held} manage={manage} command={computer.command} />
					)}
				</>
			) : null}
		</>
	);
}

function OverSsh({ held, manage }: { readonly held: Held; readonly manage: Manage }) {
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
					<RowNote>{t("unknownHost", setup.target)}</RowNote>
					<CodeSnippet>{setup.fingerprints.join("\n")}</CodeSnippet>
					<Stack direction="row" gap="xSmall">
						<Button pending={action.pending} onClick={() => void action.run((ctx) => manage.trustHost({}, ctx))}>
							{t("trust")}
						</Button>
						{cancel("cancel")}
					</Stack>
				</>
			) : null}
			{setup.kind === "choose" ? (
				<Choose key={setup.target} held={held} manage={manage} setup={setup} cancel={cancel("cancel")} />
			) : null}
			{setup.kind === "running" ? (
				<>
					<RowNote end={cancel("cancel")}>{t("running", setup.target)}</RowNote>
					{setup.lines.length === 0 ? null : <CodeSnippet>{setup.lines.join("\n")}</CodeSnippet>}
				</>
			) : null}
			{setup.kind === "failed" ? (
				<>
					<ErrorLine text={setup.problem} />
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
	readonly cancel: React.ReactNode;
};

function Choose({ held, manage, setup, cancel }: ChooseProps) {
	const { target, installed, pis } = setup;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const [pi, setPi] = useState((pis.find(({ running }) => running) ?? pis[0])?.name ?? "default");
	const options = pis.map(({ name, running, port }) => ({
		value: name,
		label: running ? t("piRunning", name, String(port ?? "?")) : t("piStopped", name),
	}));
	// A Pi of its own beside those there.
	const fresh = ["default", "always-on"].find((name) => pis.every((each) => each.name !== name));
	if (fresh !== undefined) options.push({ value: fresh, label: t("newPi", fresh) });
	return (
		<>
			<RowNote>{t(installed ? "chooseHelp" : "notInstalled", target)}</RowNote>
			{installed ? (
				<RowList>
					<PickRow label={t("pi")} options={options} value={pi} onPick={setPi} presentation="dropdown" />
				</RowList>
			) : null}
			<Stack direction="row" gap="xSmall">
				<Button pending={action.pending} onClick={() => void action.run((ctx) => manage.install({ pi }, ctx))}>
					{t("setUp")}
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
}: {
	readonly held: Held;
	readonly manage: Manage;
	readonly command: string;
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
			<RowNote>{t("commandHelp")}</RowNote>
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
	return (
		<>
			<RowHeading>{t("clients")}</RowHeading>
			<RowList>
				{held.data.clients.map(({ key, name, online }) => (
					<ValueRow
						key={key}
						label={name}
						description={`${t(online ? "clientOnline" : "clientOffline")} · ${key.slice(0, 20)}…`}
						control={
							manage === undefined ? undefined : (
								<ConfirmPopover
									trigger={<Button hierarchy="secondary">{t("revoke")}</Button>}
									title={t("revokeTitle", name)}
									text={t("revokeText")}
									act={t("revoke")}
									onConfirm={async (ctx) => {
										await manage.revoke({ key }, ctx);
									}}
								/>
							)
						}
					/>
				))}
			</RowList>
		</>
	);
}
