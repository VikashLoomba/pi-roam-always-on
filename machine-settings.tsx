// The paired computer's Settings face: its status line under its name and its Settings part for Edit.
// The status line is plain: anyone let in reads it; a person below Editor sees none of the part.
// One column, desktop and phone alike.

import { CopyButton, InlineCode, Text } from "@earendil-works/elanor-react";
import {
	RowHeading,
	RowList,
	type ThingSettingsProps,
	useMessages,
	useWatch,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import type { AlwaysOnMachine } from "./contract.ts";
import { messages } from "./messages.ts";
import { ProblemNotice } from "./problem-notice.tsx";

/** What the status line and the Settings part read of the machine: its status, plain. */
export const MACHINE_READ = ["status"] as const;

/** The status line: see the file's head. */
export function AlwaysOnMachineStatus({ held }: ThingSettingsProps<typeof AlwaysOnMachine, typeof MACHINE_READ>) {
	const { t } = useMessages(messages);
	const { status } = held.data;
	return <Text data-always-on-machine-status={status}>{status === "ready" ? t("ready") : t("unavailable")}</Text>;
}

/** The Settings part: see the file's head. */
export function AlwaysOnMachineSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof AlwaysOnMachine, typeof MACHINE_READ>) {
	const { t } = useMessages(messages);
	const edit = held.can.edit;
	const key = useWatch(edit?.key);
	const online = useWatch(edit?.online);
	const problem = useWatch(edit?.problem);
	const { status } = held.data;
	const extras = <MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />;
	if (edit === undefined || key === undefined) return extras;
	return (
		<>
			<div data-always-on-settings="">
				{status !== "ready" && problem !== null && problem !== undefined ? (
					<ProblemNotice problem={problem} />
				) : null}
				<RowHeading>{t("machine")}</RowHeading>
				<RowList>
					<ValueRow label={t("machineStatus")} description={online ? t("machineOnline") : t("machineOffline")} />
					<ValueRow
						label={t("machineClientKey")}
						description={
							<InlineCode data-always-on-key="" variant="plain">
								{key}
							</InlineCode>
						}
						control={<CopyButton aria-label={t("copyClientKey")} copiedLabel={t("copied")} value={key} />}
					/>
				</RowList>
			</div>
			{extras}
		</>
	);
}
