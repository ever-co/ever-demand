import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GraphQLAccessGuard } from '../../../graphql/access/graphql-access.guard';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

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

/** The execution context Nest gives the guard for a root field of Mutation. */
function mutation(fieldName: string, args: Record<string, unknown>) {
	const resolverArgs = [
		undefined,
		args,
		{},
		{ fieldName, parentType: { name: 'Mutation' } },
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
