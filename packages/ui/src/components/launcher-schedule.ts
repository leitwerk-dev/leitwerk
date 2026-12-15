export interface ScheduleDateTime {
	date: string;
	hour: string;
	minute: string;
	originalRunAt?: string;
}

function padScheduleNumber(value: number): string {
	return String(value).padStart(2, "0");
}

export const scheduleHourOptions = Array.from({ length: 24 }, (_, i) => padScheduleNumber(i));
export const scheduleMinuteOptions = Array.from({ length: 60 }, (_, i) => padScheduleNumber(i));

export function localScheduleDateTime(originalRunAt?: string): ScheduleDateTime {
	return originalRunAt
		? { ...localParts(new Date(originalRunAt)), originalRunAt }
		: { date: "", hour: "", minute: "" };
}

function localParts(date: Date): ScheduleDateTime {
	const month = padScheduleNumber(date.getMonth() + 1);
	const day = padScheduleNumber(date.getDate());
	return {
		date: `${date.getFullYear()}-${month}-${day}`,
		hour: padScheduleNumber(date.getHours()),
		minute: padScheduleNumber(date.getMinutes()),
	};
}

export function prefillScheduleDateTime(value: ScheduleDateTime): ScheduleDateTime {
	return value.date || value.hour || value.minute ? value : localParts(new Date());
}

export function scheduleDateTimeToIso({
	date,
	hour,
	minute,
	originalRunAt,
}: ScheduleDateTime): string | null {
	function matches(value: Date) {
		const actual = localParts(value);
		return actual.date === date && actual.hour === hour && actual.minute === minute;
	}
	// A repeated local hour can represent two instants. Preserve the saved one on unrelated edits.
	if (originalRunAt) {
		const saved = new Date(originalRunAt);
		if (Number.isFinite(saved.getTime()) && matches(saved)) return saved.toISOString();
	}
	// Date normalizes invalid dates and times, including hours skipped by daylight saving.
	const local = new Date(`${date}T${hour}:${minute}:00`);
	return Number.isFinite(local.getTime()) && matches(local) ? local.toISOString() : null;
}
