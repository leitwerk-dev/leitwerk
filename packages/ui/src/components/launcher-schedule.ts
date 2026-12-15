export interface ScheduleDateTime {
	date: string;
	hour: string;
	minute: string;
}

export interface LauncherScheduleOption {
	value: string;
	label: string;
}

function padScheduleNumber(value: number): string {
	return String(value).padStart(2, "0");
}

export function buildLauncherScheduleHourOptions(): LauncherScheduleOption[] {
	return Array.from({ length: 24 }, (_, index) => {
		const value = padScheduleNumber(index);
		return { value, label: value };
	});
}

export function buildLauncherScheduleMinuteOptions(stepMinutes = 1): LauncherScheduleOption[] {
	if (
		!Number.isInteger(stepMinutes) ||
		stepMinutes < 1 ||
		stepMinutes > 60 ||
		60 % stepMinutes !== 0
	) {
		throw new Error("stepMinutes must evenly divide 60");
	}
	return Array.from({ length: 60 / stepMinutes }, (_, index) => {
		const value = padScheduleNumber(index * stepMinutes);
		return { value, label: value };
	});
}

export function localScheduleDateTime(date?: Date): ScheduleDateTime {
	if (!date) return { date: "", hour: "", minute: "" };
	const month = padScheduleNumber(date.getMonth() + 1);
	const day = padScheduleNumber(date.getDate());
	return {
		date: `${date.getFullYear()}-${month}-${day}`,
		hour: padScheduleNumber(date.getHours()),
		minute: padScheduleNumber(date.getMinutes()),
	};
}

export function prefillScheduleDateTime(value: ScheduleDateTime): ScheduleDateTime {
	return value.date || value.hour || value.minute ? value : localScheduleDateTime(new Date());
}

export function scheduleDateTimeToIso({ date, hour, minute }: ScheduleDateTime): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
	if (!match || !/^\d{2}$/.test(hour) || !/^\d{2}$/.test(minute)) return null;
	const [, year, month, day] = match;
	const local = new Date(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour),
		Number(minute),
	);
	// Date normalizes invalid dates and times, including hours skipped by daylight saving.
	const actual = localScheduleDateTime(local);
	if (actual.date !== date || actual.hour !== hour || actual.minute !== minute) return null;
	return local.toISOString();
}
