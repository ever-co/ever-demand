import 'reflect-metadata';
import { of } from 'rxjs';
import Warehouse from '@modules/server.common/entities/Warehouse';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test. The DBService base is a stub over one stored store: `update`
// writes it, `updateOne` writes it only when it matches the filter, as
// MongoDB's findOneAndUpdate does for the filters `save` sends.
const stored: {
	carriersIds?: unknown;
	usedCarriersIds?: unknown;
	name?: string;
} = {};

/** Whether the stored store matches a filter of `_id` and `carriersIds: { $all }`. */
function matches(filter: Record<string, any>): boolean {
	for (const key of Object.keys(filter)) {
		if (key === '_id') {
			continue;
		}

		if (
			key !== 'carriersIds' ||
			Object.keys(filter[key]).join() !== '$all'
		) {
			throw new Error(`Unexpected filter ${JSON.stringify(filter)}`);
		}

		const list = Array.isArray(stored.carriersIds)
			? stored.carriersIds
			: [];

		// MongoDB: `$all: []` matches no document
		if (
			filter[key].$all.length === 0 ||
			!filter[key].$all.every((id: string) => list.includes(id))
		) {
			return false;
		}
	}

	return true;
}

const write = (updateObject: Record<string, unknown>) => {
	for (const key of ['carriersIds', 'usedCarriersIds', 'name']) {
		if (key in updateObject) {
			stored[key] = updateObject[key];
		}
	}

	return { ...stored };
};

const mockDb = {
	get: jest.fn(),
	update: jest.fn(
		async (_id: string, updateObject: Record<string, unknown>) =>
			write(updateObject),
	),
	updateOne: jest.fn(
		async (
			filter: Record<string, any>,
			updateObject: Record<string, unknown>,
		) => (matches(filter) ? write(updateObject) : null),
	),
};

jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
	serialization: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {
		update(id, updateObject) {
			return mockDb.update(id, updateObject);
		}
		updateOne(filter, updateObject) {
			return mockDb.updateOne(filter, updateObject);
		}
		get(id) {
			return mockDb.get(id);
		}
		getObjectId(id) {
			return id;
		}
	},
}));
jest.mock('../../../env', () => ({
	env: { USER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('../../../services/auth', () => ({}));

import { WarehousesService } from '../../../services/warehouses/WarehousesService';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

/**
 * carriersIds lists the carriers an admin assigned to a store, and a store
 * login edits, re-passwords and removes every carrier listed there
 * (WarehousesCarriersService.getOwnCarrier). warehouse.save let a store login
 * write the whole list, so it could add any carrier of the tenant and take it
 * over (T-3025). A store login may now drop carriers from its carriersIds
 * (the merchant app's "delete carrier") but never add one. Admins and the
 * server's own calls (no login) are unchanged.
 */
describe('WarehousesService.save: a store login and its carriersIds (T-3025)', () => {
	const storeId = '5c4f1b3e2d4a1b0012345678';
	const assigned = '5f1e2d3c4b5a69788796a701';
	const assignedToo = '5f1e2d3c4b5a69788796a702';
	/** a carrier no admin assigned to the store */
	const claimed = '5f1e2d3c4b5a69788796a703';
	const storeToken = 'store-token';
	const adminToken = 'admin-token';
	const storeLogin: TenantCtx = {
		tenantId: '0000000000000000000000aa',
		actor: { id: storeId, role: 'warehouse' },
	};
	const adminLogin: TenantCtx = {
		tenantId: '0000000000000000000000aa',
		actor: { id: 'admin-1', role: 'admin', tenantRole: 'admin' },
	};
	const notAllowed =
		/^Not allowed: a store login can not add carriers to its carriersIds/;

	let service: WarehousesService;

	// `save` gets what the socket serializer builds: `new Warehouse(input)`.
	const serialized = (input: object) =>
		new Warehouse({
			_id: storeId,
			barcodeData: 'code',
			name: 'Store',
			...input,
		} as any);

	const saveAs = (
		ctx: TenantCtx | undefined,
		input: object,
		token: string,
	) =>
		ctx
			? TenantContext.run(ctx, () =>
					service.save(serialized(input), token),
				)
			: service.save(serialized(input), token);

	beforeEach(() => {
		for (const key of Object.keys(stored)) {
			delete stored[key];
		}
		Object.assign(stored, {
			name: 'Store',
			carriersIds: [assigned, assignedToo],
			usedCarriersIds: [],
		});
		mockDb.update.mockClear();
		mockDb.updateOne.mockClear();
		mockDb.get.mockReset();
		mockDb.get.mockImplementation(() =>
			of({ id: storeId, isDeleted: false }),
		);

		service = new WarehousesService(
			{} as any,
			(() => ({
				getVerifiedId: (token: string, role: string) =>
					token === storeToken && role === 'warehouse'
						? storeId
						: token === adminToken && role === 'admin'
							? 'admin-1'
							: null,
			})) as any,
		);
	});

	it('refuses a store login that adds a carrier to its carriersIds, and writes nothing', async () => {
		for (const input of [
			{ carriersIds: [assigned, assignedToo, claimed] },
			{ carriersIds: [claimed] },
			// a dotted path writes one entry of the list
			{ 'carriersIds.2': claimed },
			{ 'carriersIds.0': claimed },
			// Mongoose would cast these to a list with the claimed id
			{ carriersIds: claimed },
			{ carriersIds: [assigned, { _id: claimed }] },
			{ carriersIds: [assigned, 1] },
		]) {
			await expect(
				saveAs(storeLogin, { name: 'Renamed', ...input }, storeToken),
			).rejects.toThrow(notAllowed);
		}

		// no write, or one that matched nothing
		expect(mockDb.update).not.toHaveBeenCalled();
		for (const result of mockDb.updateOne.mock.results) {
			expect(await result.value).toBeNull();
		}
		expect(stored).toEqual({
			name: 'Store',
			carriersIds: [assigned, assignedToo],
			usedCarriersIds: [],
		});
	});

	it("refuses a carrier an admin removed from the store's carriersIds after the merchant app read it", async () => {
		// the admin's write lands while the store's save runs
		mockDb.get.mockImplementation(() => {
			stored.carriersIds = [assigned];
			return of({ id: storeId, isDeleted: false });
		});

		await expect(
			saveAs(
				storeLogin,
				{ name: 'New name', carriersIds: [assigned, assignedToo] },
				storeToken,
			),
		).rejects.toThrow(notAllowed);

		expect(stored).toEqual({
			name: 'Store',
			carriersIds: [assigned],
			usedCarriersIds: [],
		});
	});

	it('lets a store login keep its carriersIds, drop some or all of them, and add to its usedCarriersIds', async () => {
		const cases: [object, unknown][] = [
			// the merchant app sends the list it read
			[{ carriersIds: [assigned, assignedToo] }, [assigned, assignedToo]],
			// its "delete carrier"
			[{ carriersIds: [assignedToo] }, [assignedToo]],
			[{ carriersIds: [] }, []],
			// its "add carriers" (existing or new) writes usedCarriersIds only
			[{ usedCarriersIds: [claimed] }, [assigned, assignedToo]],
		];

		for (const [input, carriersIds] of cases) {
			stored.carriersIds = [assigned, assignedToo];

			await expect(
				saveAs(storeLogin, { name: 'New name', ...input }, storeToken),
			).resolves.toMatchObject({ name: 'New name' });
			expect(stored.carriersIds).toEqual(carriersIds);
		}

		expect(stored.usedCarriersIds).toEqual([claimed]);
	});

	it("lets admins and the server's own calls (no login) set every carrier in carriersIds", async () => {
		for (const ctx of [adminLogin, undefined]) {
			stored.carriersIds = [assigned];

			await expect(
				saveAs(ctx, { carriersIds: [assigned, claimed] }, adminToken),
			).resolves.toBeDefined();
			expect(stored.carriersIds).toEqual([assigned, claimed]);
		}
	});
});
