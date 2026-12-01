import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import { GraphQLAccessGuard } from '../../../graphql/access/graphql-access.guard';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

// The order resolver runs on the real OrdersService; keep its heavy service
// graph (mongoose models, env, router wiring) out of this unit test.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {},
	ExistenceEventType: { Updated: 'updated' },
}));
jest.mock('../../../env', () => ({
	env: { STRIPE_SECRET_KEY: 'test-stripe-key' },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
	WarehousesProductsService: class {},
}));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
jest.mock('../../../services/carriers/CarriersService', () => ({
	__esModule: true,
	default: class {},
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('stripe', () => ({
	__esModule: true,
	default: jest.fn().mockImplementation(() => ({})),
}));

import { OrdersService } from '../../../services/orders/OrdersService';
import { OrderResolver } from '../../../graphql/orders/order.resolver';
import { WarehouseOrdersResolver } from '../../../graphql/warehouses-orders/warehouses-orders.resolver';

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

/**
 * The execution context Nest gives the guard for a root field of Mutation
 * (or of `parentType`).
 */
function mutation(
	fieldName: string,
	args: Record<string, unknown>,
	parentType: 'Query' | 'Mutation' = 'Mutation',
) {
	const resolverArgs = [
		undefined,
		args,
		{},
		{ fieldName, parentType: { name: parentType } },
	];

	return {
		getType: () => 'graphql',
		getArgs: () => resolverArgs,
		getArgByIndex: (i: number) => resolverArgs[i],
		getClass: () => class WarehouseProductsResolver {},
		getHandler: () => function handler() {},
	} as any;
}

function canActivate(
	ctx: TenantCtx,
	fieldName: string,
	args: Record<string, unknown>,
) {
	return TenantContext.run(ctx, () =>
		new GraphQLAccessGuard().canActivate(mutation(fieldName, args)),
	);
}

const OPERATIONS: Record<string, Record<string, unknown>> = {
	removeWarehouseProducts: { productsIds: ['p1'] },
	addWarehouseProducts: {
		products: [{ product: 'p1', price: 1, initialPrice: 1, count: 1 }],
	},
};

describe("a store login and another store's products over GraphQL (T-2963)", () => {
	it.each(Object.keys(OPERATIONS))(
		"refuses %s on another store's id",
		(op) => {
			expect(() =>
				canActivate(storeA, op, {
					warehouseId: STORE_B,
					...OPERATIONS[op],
				}),
			).toThrow(new ForbiddenException(`Not allowed: ${op}`));
		},
	);

	it.each(Object.keys(OPERATIONS))(
		'lets the store run %s on its own id',
		(op) => {
			expect(
				canActivate(storeA, op, {
					warehouseId: STORE_A,
					...OPERATIONS[op],
				}),
			).toBe(true);
		},
	);

	it.each(Object.keys(OPERATIONS))(
		'lets an admin run %s on any store of the tenant',
		(op) => {
			expect(
				canActivate(staffAdmin, op, {
					warehouseId: STORE_B,
					...OPERATIONS[op],
				}),
			).toBe(true);
		},
	);

	it('refuses the store when the store id is missing', () => {
		expect(() =>
			canActivate(storeA, 'removeWarehouseProducts', {
				productsIds: ['p1'],
			}),
		).toThrow(ForbiddenException);
	});
});

/**
 * updateWarehousePassword checks the current password, then sets a new one.
 * A store login may call it for its own store only: store A could loop over
 * store B's id with guessed passwords and take store B's login over. Admins
 * keep it on every store (the admin app's store page changes it) (T-3043).
 */
describe("a store login and another store's password over GraphQL (T-3043)", () => {
	const password = { current: 'guess', new: 'taken-over' };
	const storeB: TenantCtx = {
		tenantId: TENANT,
		actor: { id: STORE_B, role: 'warehouse' },
	};

	it("refuses store A's login on store B's id", () => {
		expect(() =>
			canActivate(storeA, 'updateWarehousePassword', {
				id: STORE_B,
				password,
			}),
		).toThrow(
			new ForbiddenException('Not allowed: updateWarehousePassword'),
		);
	});

	it('refuses a store login when the store id is missing or not a plain id', () => {
		expect(() =>
			canActivate(storeA, 'updateWarehousePassword', { password }),
		).toThrow(ForbiddenException);
		expect(() =>
			canActivate(storeA, 'updateWarehousePassword', {
				id: [STORE_A],
				password,
			}),
		).toThrow(ForbiddenException);
	});

	it.each([
		['store A, its own id', storeA, STORE_A],
		['store B, its own id', storeB, STORE_B],
		['an admin, any store of the tenant', staffAdmin, STORE_B],
	] as [string, TenantCtx, string][])('lets %s through', (_who, ctx, id) => {
		expect(
			canActivate(ctx, 'updateWarehousePassword', { id, password }),
		).toBe(true);
	});
});

/**
 * updateOrderWarehouseStatus names the order, not its store: the guard lets
 * the store roles in, and OrdersService compares the store of the order with
 * the login (T-2967).
 */
describe("a store login and another store's orders over GraphQL (T-2967)", () => {
	const ORDER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
	const args = { orderId: ORDER_ID, status: 'PackagingFinished' };
	let stored: Record<string, any>;
	let findOneAndUpdate: jest.Mock;
	let resolver: OrderResolver;

	beforeEach(() => {
		// an order of store B
		stored = {
			_id: ORDER_ID,
			warehouse: STORE_B,
			isCancelled: false,
			isPaid: false,
			warehouseStatus: OrderWarehouseStatus.PackagingStarted,
		};

		findOneAndUpdate = jest.fn((_filter: any, updateObj: any) => ({
			lean: () => ({
				exec: async () => {
					Object.assign(stored, updateObj);
					return { ...stored };
				},
			}),
		}));

		const service = new OrdersService(
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);
		const read = async () => ({
			id: ORDER_ID,
			...stored,
			warehouseId: stored.warehouse,
		});

		Object.assign(service as any, {
			_throwIfNotExists: jest.fn(async () => undefined),
			_get: jest.fn(read),
			getCurrent: jest.fn(read),
			Model: { findOneAndUpdate },
			existence: { next: jest.fn() },
		});

		resolver = new OrderResolver(
			service,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);
	});

	/** The guard, then the resolver, in the login's context, as Nest runs them. */
	function updateOrderWarehouseStatus(ctx: TenantCtx) {
		return TenantContext.run(ctx, async () => {
			expect(
				new GraphQLAccessGuard().canActivate(
					mutation('updateOrderWarehouseStatus', args),
				),
			).toBe(true);

			return resolver.updateOrderWarehouseStatus(undefined, args);
		});
	}

	it("refuses store A's login on store B's order, which keeps its status", async () => {
		await expect(updateOrderWarehouseStatus(storeA)).rejects.toThrow(
			/^Not allowed: order .* belongs to another store$/,
		);

		expect(findOneAndUpdate).not.toHaveBeenCalled();
		expect(stored.warehouseStatus).toBe(
			OrderWarehouseStatus.PackagingStarted,
		);
	});

	it.each([
		[
			'store B, its own order',
			{ tenantId: TENANT, actor: { id: STORE_B, role: 'warehouse' } },
		],
		['an admin', staffAdmin],
	] as [string, TenantCtx][])(
		'lets %s change the status',
		async (_who, ctx) => {
			const order = await updateOrderWarehouseStatus(ctx);

			expect(order.warehouseStatus).toBe(
				OrderWarehouseStatus.PackagingFinished,
			);
			expect(stored.warehouseStatus).toBe(
				OrderWarehouseStatus.PackagingFinished,
			);
		},
	);
});

/**
 * removeUserOrders soft-deletes every order a customer has at the store of
 * its `storeId` argument (the merchant app's customers page sends its own
 * store). It checked the role only, so store A's login could hide store B's
 * orders of that customer from store B's lists and the customer's history
 * (T-3045). A store login runs it on its own store only; admins on every
 * store of the tenant.
 */
describe("a store login and another store's customer orders: removeUserOrders (T-3045)", () => {
	const USER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
	let updateMany: jest.Mock;
	let resolver: WarehouseOrdersResolver;

	beforeEach(() => {
		updateMany = jest.fn(() => ({
			exec: async () => ({ matchedCount: 2, modifiedCount: 2 }),
		}));
		const orders = { Model: { updateMany } } as any;
		resolver = new WarehouseOrdersResolver({} as any, orders);
	});

	/** The guard, then the resolver, in the login's context, as Nest runs them. */
	function removeUserOrders(ctx: TenantCtx, args: Record<string, unknown>) {
		return TenantContext.run(ctx, () => {
			new GraphQLAccessGuard().canActivate(
				mutation('removeUserOrders', args, 'Query'),
			);

			return resolver.removeUserOrders(undefined, args as any);
		});
	}

	it("refuses store A's login on store B's id and soft-deletes nothing", () => {
		expect(() =>
			removeUserOrders(storeA, { storeId: STORE_B, userId: USER_ID }),
		).toThrow(new ForbiddenException('Not allowed: removeUserOrders'));

		expect(updateMany).not.toHaveBeenCalled();
	});

	it('refuses the store when the store id is missing or not a plain id', () => {
		for (const storeId of [undefined, [STORE_A], { id: STORE_A }]) {
			expect(() =>
				removeUserOrders(storeA, { storeId, userId: USER_ID }),
			).toThrow(new ForbiddenException('Not allowed: removeUserOrders'));
		}

		expect(updateMany).not.toHaveBeenCalled();
	});

	it.each([
		[
			'store B, on its own id',
			{ tenantId: TENANT, actor: { id: STORE_B, role: 'warehouse' } },
		],
		['an admin, on any store of the tenant', staffAdmin],
	] as [string, TenantCtx][])(
		"lets %s soft-delete store B's orders of the customer",
		async (_who, ctx) => {
			await expect(
				removeUserOrders(ctx, { storeId: STORE_B, userId: USER_ID }),
			).resolves.toEqual({ number: 2, modified: 2 });

			expect(updateMany).toHaveBeenCalledTimes(1);
			const [filter, update] = updateMany.mock.calls[0];
			expect(filter).toEqual({
				'user._id': expect.anything(),
				warehouse: STORE_B,
				isDeleted: false,
			});
			expect(String(filter['user._id'])).toBe(USER_ID);
			expect(update).toEqual({ isDeleted: true });
		},
	);
});
