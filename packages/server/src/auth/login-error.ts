/** @internal */
export class LoginError extends Error {
	constructor(
		readonly reason: "denied" | "expired" | "cancelled" | "unavailable",
		detail?: string,
	) {
		super(detail ?? reason);
	}
}
