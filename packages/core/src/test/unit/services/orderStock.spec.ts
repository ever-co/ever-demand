import { increaseOrderSoldCounts } from '../../../services/warehouses/orderStock';

describe('increaseOrderSoldCounts', () => {
	const lines = [
		{ productId: 'p1', count: 2 },
		{ productId: 'p2', count: 1 },
		{ productId: 'p3', count: 4 },
	];

	let stock: {
		decreaseCount: jest.Mock;
		increaseCount: jest.Mock;
		increaseSoldCount: jest.Mock;
	};
	let log: { info: jest.Mock; error: jest.Mock };
	// Sold counts in the database, raised only by the fake increaseSoldCount
	let sold: { [productId: string]: number };

	const raise = () =>
		increaseOrderSoldCounts(stock as any, log as any, 'w1', lines);

	beforeEach(() => {
		sold = { p1: 0, p2: 0, p3: 0 };

		stock = {
			decreaseCount: jest.fn(async () => undefined),
			increaseCount: jest.fn(async () => undefined),
			increaseSoldCount: jest.fn(async (_w, productId, count) => {
				sold[productId] += count;
			}),
		};

		log = { info: jest.fn(), error: jest.fn() };
	});

	it('raises the sold count of every line', async () => {
		await raise();

		expect(stock.increaseSoldCount.mock.calls).toEqual([
			['w1', 'p1', 2],
			['w1', 'p2', 1],
			['w1', 'p3', 4],
		]);
		expect(sold).toEqual({ p1: 2, p2: 1, p3: 4 });
		expect(log.error).not.toHaveBeenCalled();
	});

	it('still raises the other lines when one line fails, logs that line and resolves', async () => {
		// the store removed p2 after the order took its stock
		const removed = new Error('Cannot find product');
		const raiseSold = stock.increaseSoldCount.getMockImplementation()!;
		stock.increaseSoldCount.mockImplementation(
			async (w, productId, count) => {
				if (productId === 'p2') {
					throw removed;
				}
				return raiseSold(w, productId, count);
			}
		);

		await expect(raise()).resolves.toBeUndefined();

		expect(sold).toEqual({ p1: 2, p2: 0, p3: 4 });
		expect(log.error).toHaveBeenCalledTimes(1);
		expect(log.error).toHaveBeenCalledWith(
			{ warehouseId: 'w1', productId: 'p2', count: 1, err: removed },
			expect.any(String)
		);
	});

	it('logs every failed line and resolves when no line can be raised', async () => {
		const down = new Error('database down');
		stock.increaseSoldCount.mockRejectedValue(down);

		await expect(raise()).resolves.toBeUndefined();

		expect(stock.increaseSoldCount).toHaveBeenCalledTimes(3);
		expect(log.error.mock.calls.map(([fields]) => fields)).toEqual([
			{ warehouseId: 'w1', productId: 'p1', count: 2, err: down },
			{ warehouseId: 'w1', productId: 'p2', count: 1, err: down },
			{ warehouseId: 'w1', productId: 'p3', count: 4, err: down },
		]);
	});

	it('resolves when a write throws before it returns a promise', async () => {
		const broken = new Error('not connected');
		stock.increaseSoldCount.mockImplementationOnce(() => {
			throw broken;
		});

		await expect(raise()).resolves.toBeUndefined();

		// the lines after it are still raised
		expect(sold).toEqual({ p1: 0, p2: 1, p3: 4 });
		expect(log.error).toHaveBeenCalledWith(
			{ warehouseId: 'w1', productId: 'p1', count: 2, err: broken },
			expect.any(String)
		);
	});
});
