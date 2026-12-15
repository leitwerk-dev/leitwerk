import type { DashboardResponseBody } from "@leitwerk-dev/protocol/http-contracts";

/** Snapshot state retained across refresh failures. @internal */
export interface DashboardLoadState<T = DashboardResponseBody> {
	data: T | null;
	loading: boolean;
	error: string | null;
}

/** Coalesces refresh triggers and invalidates responses after disposal. @internal */
export function createDashboardRefresh<T = DashboardResponseBody>(
	fetchSnapshot: (signal: AbortSignal) => Promise<T>,
	publish: (state: DashboardLoadState<T>) => void,
	failure = "Couldn't refresh the dashboard. Try again.",
) {
	let state: DashboardLoadState<T> = { data: null, loading: false, error: null };
	let active: Promise<void> | null = null;
	let disposed = false;
	let controller: AbortController | null = null;
	return {
		refresh(): Promise<void> {
			if (disposed) return Promise.resolve();
			if (active) return active;
			controller = new AbortController();
			const signal = controller.signal;
			state = { ...state, loading: true, error: null };
			publish(state);
			active = Promise.resolve()
				.then(() => fetchSnapshot(signal))
				.then(
					(data) => ({ data, error: null }),
					() => ({ data: state.data, error: failure }),
				)
				.then((next) => {
					active = null;
					if (!disposed) {
						state = { data: next.data, loading: false, error: next.error };
						publish(state);
					}
				});
			return active;
		},
		dispose() {
			disposed = true;
			controller?.abort();
		},
	};
}
