// Settings face for an Always-on machine: status line, online status, client key, and `<MachineSettingsExtras>`.

import { CopyButton, InlineCode, Stack, Text } from "@earendil-works/elanor-react";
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

export const MACHINE_READ = ["status"] as const;

export function AlwaysOnMachineStatus({ held }: ThingSettingsProps<typeof AlwaysOnMachine, typeof MACHINE_READ>) {
	const { t } = useMessages(messages);
	const { status } = held.data;
	return <Text data-always-on-machine-status={status}>{status === "ready" ? t("ready") : t("unavailable")}</Text>;
}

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
	const extras = <MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />;
	if (edit === undefined || key === undefined || online === undefined) return extras;
	return (
		<>
			<Stack align="stretch" gap="small" data-always-on-machine="">
				<RowHeading>{t("machine")}</RowHeading>
				<RowList>
					<ValueRow label={t("machineStatus")} description={online ? t("machineOnline") : t("machineOffline")} />
					<ValueRow
						label={t("machineClientKey")}
						description={<InlineCode variant="plain">{key}</InlineCode>}
						control={<CopyButton aria-label={t("copyClientKey")} copiedLabel={t("copied")} value={key} />}
					/>
				</RowList>
			</Stack>
			{extras}
		</>
	);
}
