/** @public */
export async function waitForValue<T>(
	read: () => T | Promise<T>,
	predicate: (value: T) => boolean,
	timeoutMs = 5_000,
	options?: {
		intervalMs?: number;
		formatTimeoutError?: (lastValue: T) => string;
	},
): Promise<T> {
	const intervalMs = options?.intervalMs ?? 25;
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const value = await read();
		if (predicate(value)) {
			return value;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				options?.formatTimeoutError
					? options.formatTimeoutError(value)
					: "Timed out waiting for value",
			);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
