import 'reflect-metadata';
import { routerName } from '../../../@pyro/io/router/router';
import { AsyncListenerHandler } from '../../../@pyro/io/listener/handler/async';
import { ObservableListenerHandler } from '../../../@pyro/io/listener/handler/observable';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';
import { of } from 'rxjs';

// invite.create in SOCKET_ACCESS reads the env when it is read (not here)
jest.mock('../../../env', () => ({ env: { SETTING_INVITES_ENABLED: false } }));

const TENANT = '0000000000000000000000aa';
const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';

const storeA: TenantCtx = {
	tenantId: TENANT,
	actor: { id: STORE_A, role: 'warehouse' },
};
const staffAdmin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin1', role: 'admin', tenantRole: 'staff' },
};

/** The router of the merchant app's product writes (WarehousesProductsService). */
@routerName('warehouse-products')
class StoreProductsRouter {}

/**
 * The warehouse-products listeners that change a store's products, each with
 * the arguments after the store id that the apps send.
 */
const WRITES: Record<string, unknown[]> = {
	remove: [['p1']],
	add: [[{ product: 'p1', price: 1, initialPrice: 1, count: 1 }]],
	increaseCount: ['p1', 1],
	increaseSoldCount: ['p1', 1],
	saveUpdated: [{ _id: 'wp1', product: 'p1', price: 1 }],
	changePrice: ['p1', 1],
	decreaseCount: ['p1', 1],
	decreaseSoldCount: ['p1', 1],
	changeProductAvailability: ['p1', false],
	changeProductTakeaway: ['p1', true],
	changeProductDelivery: ['p1', false],
};

/** A listener named `name` that records its calls. */
function listenerNamed(name: string) {
	const calls: unknown[][] = [];
	const listener = {
		async [name](...args: unknown[]) {
			calls.push(args);
			return 'done';
		},
	}[name];

	return { listener, calls };
}

/** Calls the listener `name` over a socket in `ctx`; resolves with its callback's arguments. */
async function callAs(ctx: TenantCtx, name: string, args: unknown[]) {
	const { listener, calls } = listenerNamed(name);
	const handler = new AsyncListenerHandler(
		new StoreProductsRouter() as any,
		listener as any,
		{ id: 'socket1', on: jest.fn() } as any,
		{ info: jest.fn(), error: jest.fn(), warn: jest.fn() } as any,
	);
	const callback = jest.fn();

	await TenantContext.run(ctx, () =>
		handler.handleRequest([...args, callback]),
	);

	expect(callback).toHaveBeenCalledTimes(1);
	const [err, data] = callback.mock.calls[0];

	return { err, data, ran: calls.length > 0 };
}

describe("a store login and another store's products over socket.io (T-2963)", () => {
	it.each(Object.keys(WRITES))(
		"refuses warehouse-products.%s on another store's id, without running it",
		async (name) => {
			const { err, ran } = await callAs(storeA, name, [
				STORE_B,
				...WRITES[name],
			]);

			expect(ran).toBe(false);
			expect(err).toEqual({
				__isError__: true,
				name: 'SocketAccessError',
				message: `Not allowed: warehouse-products.${name}`,
			});
		},
	);

	it.each(Object.keys(WRITES))(
		"runs warehouse-products.%s on the store's own id",
		async (name) => {
			const { err, data, ran } = await callAs(storeA, name, [
				STORE_A,
				...WRITES[name],
			]);

			expect(err).toBeNull();
			expect(data).toBe('done');
			expect(ran).toBe(true);
		},
	);

	it.each(Object.keys(WRITES))(
		'runs warehouse-products.%s for an admin on any store of the tenant',
		async (name) => {
			const { err, ran } = await callAs(staffAdmin, name, [
				STORE_B,
				...WRITES[name],
			]);

			expect(err).toBeNull();
			expect(ran).toBe(true);
		},
	);

	it('refuses a store id that is not a plain string, even one that prints as its own', async () => {
		for (const id of [[STORE_A], { toString: () => STORE_A }, undefined]) {
			const { err, ran } = await callAs(storeA, 'changePrice', [
				id,
				'p1',
				1,
			]);

			expect(ran).toBe(false);
			expect(err?.name).toBe('SocketAccessError');
		}
	});

	it('keeps the reads of a store public', async () => {
		const { err, ran } = await callAs(
			{ tenantId: TENANT },
			'getProductsCount',
			[STORE_B],
		);

		expect(err).toBeNull();
		expect(ran).toBe(true);
	});

	it('checks the store id of an observable listener call too', async () => {
		// no warehouse-products stream writes today; the check is the same code
		const handlers: Record<string, (...a: any[]) => void> = {};
		const emit = jest.fn();
		const socket = {
			id: 'socket1',
			on: (event: string, fn: (...a: any[]) => void) =>
				(handlers[event] = fn),
			emit,
		};
		let ran = false;
		const changePrice = function changePrice() {
			ran = true;
			return of('done');
		};
		const handler = new ObservableListenerHandler(
			new StoreProductsRouter() as any,
			changePrice as any,
			socket as any,
			{ info: jest.fn(), error: jest.fn(), warn: jest.fn() } as any,
		);

		await TenantContext.run(storeA, () =>
			handler.handleRequest([STORE_B, 'p1', 1, 'call1']),
		);
		handlers['call1_subscribe']('sub1');

		expect(ran).toBe(false);
		expect(emit).toHaveBeenCalledWith('sub1_error', {
			__isError__: true,
			name: 'SocketAccessError',
			message: 'Not allowed: warehouse-products.changePrice',
		});
	});
});
