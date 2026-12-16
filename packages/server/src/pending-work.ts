/** Count unfinished work without holding a lock across extension callbacks. @internal */
export class PendingWork {
	private count = 0;

	get busy() {
		return this.count !== 0;
	}

	begin(): Disposable {
		this.count++;
		return {
			[Symbol.dispose]: () => {
				this.count--;
			},
		};
	}
}
