import 'reflect-metadata';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only the carrier writes (`updateCarrier()`,
// `updateCarrierStatus()`, `removeCarrier()` and `removeCarriersByIds()`) are
// exercised, against stub services. The T-3025 block at the end runs the
// real WarehousesCarriersService.getOwnCarrier on stub stores and carriers.
jest.mock('../../../services/carriers', () => ({ CarriersService: class {} }));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesCarriersService: class {},
}));
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server/entity-service', () => ({
	EntityService: class {},
}));
jest.mock('../../../services/warehouses/WarehousesService', () => ({
	WarehousesService: class {},
}));
jest.mock('../../../services/auth', () => ({}));
jest.mock('../../../env', () => ({ env: {} }));

import { CarrierResolver } from '../../../graphql/carriers/carrier.resolver';
import { WarehousesCarriersService } from '../../../services/warehouses/WarehousesCarriersService';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

/**
 * A store login (the merchant app) changes its own carriers only (T-3002):
 * updateCarrier and updateCarrierStatus used to write any carrier of the
 * tenant for every store login. Which carriers are a store's own is
 * WarehousesCarriersService.getOwnCarrier's call, stubbed here.
 */
describe('CarrierResolver: a store login on carriers (T-3002)', () => {
	const t = '0000000000000000000000aa';
	const storeA: TenantCtx = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' },
	};
	const admin: TenantCtx = {
		tenantId: t,
		actor: { id: 'a', role: 'admin', tenantRole: 'staff' },
	};
	const carrierLogin: TenantCtx = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'carrier' },
	};
	/** store A's own carrier (getOwnCarrier finds it) */
	const own = 'carrier-own';
	/** another store's carrier */
	const other = 'carrier-other';
	const refusal = (id: string) =>
		`Not allowed: carrier ${id} is not this store's carrier`;

	let update: jest.Mock;
	let updateStatus: jest.Mock;
	let throwIfNotExists: jest.Mock;
	let getOwnCarrier: jest.Mock;
	let resolver: CarrierResolver;

	beforeEach(() => {
		update = jest.fn(async (id, updateInput) => ({ id, ...updateInput }));
		updateStatus = jest.fn(async (id, status) => ({ id, status }));
		throwIfNotExists = jest.fn(async () => undefined);
		getOwnCarrier = jest.fn(async (warehouseId: string, id: string) =>
			warehouseId === 'storeA' && id === own ? { id } : null,
		);

		resolver = new CarrierResolver(
			{ update, updateStatus, throwIfNotExists } as any,
			{} as any,
			{ getOwnCarrier } as any,
		);
	});

	const updateCarrier = (id: string) =>
		resolver.updateCarrier(undefined, {
			id,
			updateInput: { username: 'mallory', isActive: false },
		});
	const updateCarrierStatus = (id: string) =>
		resolver.updateCarrierStatus(undefined, { id, status: 'Blocked' });

	it("refuses a store login on another store's carrier, and writes nothing", async () => {
		await TenantContext.run(storeA, async () => {
			await expect(updateCarrier(other)).rejects.toThrow(refusal(other));
			await expect(updateCarrierStatus(other)).rejects.toThrow(
				refusal(other),
			);
		});

		expect(getOwnCarrier.mock.calls).toEqual([
			['storeA', other],
			['storeA', other],
		]);
		expect(update).not.toHaveBeenCalled();
		expect(updateStatus).not.toHaveBeenCalled();
	});

	it('lets a store login change its own carrier', async () => {
		await TenantContext.run(storeA, async () => {
			await expect(updateCarrier(own)).resolves.toEqual({
				id: own,
				username: 'mallory',
				isActive: false,
			});
			// CarrierStatus.Blocked
			await expect(updateCarrierStatus(own)).resolves.toEqual({
				id: own,
				status: 2,
			});
		});

		expect(update).toHaveBeenCalledTimes(1);
		expect(updateStatus.mock.calls).toEqual([[own, 2]]);
	});

	it('lets admins, a carrier login (GraphQLAccessGuard limits it to its own record) and the server change every carrier', async () => {
		for (const ctx of [admin, carrierLogin, undefined]) {
			const call = async () => {
				await updateCarrier(other);
				await updateCarrierStatus(other);
			};

			await (ctx ? TenantContext.run(ctx, call) : call());
		}

		expect(getOwnCarrier).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(3);
		expect(updateStatus).toHaveBeenCalledTimes(3);
	});

	it('answers updateCarrierStatus with the carrier, and with its error', async () => {
		await TenantContext.run(admin, async () => {
			await expect(updateCarrierStatus(other)).resolves.toEqual({
				id: other,
				status: 2,
			});

			updateStatus.mockRejectedValueOnce(
				new Error(`Carrier with id '${other}' does not exists!`),
			);
			await expect(updateCarrierStatus(other)).rejects.toThrow(
				'does not exists',
			);
		});
	});
});

/**
 * removeCarrier deletes the carrier record and removeCarriersByIds marks
 * carriers deleted. Any store login used to remove every carrier of the
 * tenant with them (T-3012): the resolver did not check whose carrier it was.
 * A store login now removes its own carriers only, and removeCarriersByIds
 * refuses the whole list, writing nothing, when one id is not the store's
 * own. Which carriers are a store's own is WarehousesCarriersService
 * .getOwnCarrier's call, stubbed here.
 */
describe('CarrierResolver: a store login removes its own carriers only (T-3012)', () => {
	const t = '0000000000000000000000aa';
	const storeA: TenantCtx = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' },
	};
	const admin: TenantCtx = {
		tenantId: t,
		actor: { id: 'a', role: 'admin', tenantRole: 'admin' },
	};
	/** store A's own carriers (getOwnCarrier finds them) */
	const own = 'carrier-own';
	const ownToo = 'carrier-own-too';
	/** another store's carrier */
	const other = 'carrier-other';
	/** listed by store A and by another store, so no store's own */
	const shared = 'carrier-shared';
	/** no carrier has this id */
	const unknown = 'carrier-unknown';
	const refusal = (id: string) =>
		`Not allowed: carrier ${id} is not this store's carrier`;
	const notAList = 'Not allowed: ids must be a list of carrier ids';

	let remove: jest.Mock;
	let removeMultipleByIds: jest.Mock;
	let find: jest.Mock;
	let throwIfNotExists: jest.Mock;
	let getOwnCarrier: jest.Mock;
	let resolver: CarrierResolver;

	beforeEach(() => {
		remove = jest.fn(async () => undefined);
		removeMultipleByIds = jest.fn(async () => undefined);
		// the listed carriers that exist and are not removed
		find = jest.fn(async ({ _id }: { _id: { $in: string[] } }) =>
			_id.$in.filter((id) => id !== unknown).map((id) => ({ id })),
		);
		throwIfNotExists = jest.fn(async (id: string) => {
			if (id === unknown) {
				throw new Error(`Carrier with id '${id}' does not exists!`);
			}
		});
		getOwnCarrier = jest.fn(async (warehouseId: string, id: string) =>
			warehouseId === 'storeA' && (id === own || id === ownToo)
				? { id }
				: null,
		);

		resolver = new CarrierResolver(
			{ remove, removeMultipleByIds, find, throwIfNotExists } as any,
			{} as any,
			{ getOwnCarrier } as any,
		);
	});

	const removeCarrier = (id: string) =>
		resolver.removeCarrier(undefined, { id });
	const removeCarriersByIds = (ids: unknown) =>
		resolver.removeCarriersByIds(undefined, { ids: ids as string[] });

	it("refuses a store login's removeCarrier on another store's carrier, a carrier two stores list and an unknown id, and removes nothing", async () => {
		await TenantContext.run(storeA, async () => {
			for (const id of [other, shared, unknown]) {
				await expect(removeCarrier(id)).rejects.toThrow(refusal(id));
			}
		});

		expect(getOwnCarrier.mock.calls).toEqual([
			['storeA', other],
			['storeA', shared],
			['storeA', unknown],
		]);
		// refused before any read or write of the carrier
		expect(throwIfNotExists).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("refuses a store login's whole removeCarriersByIds when one id is not its own, and writes nothing", async () => {
		await TenantContext.run(storeA, async () => {
			for (const id of [other, shared, unknown]) {
				await expect(removeCarriersByIds([id])).rejects.toThrow(
					refusal(id),
				);
				// its own carriers in the same list are not removed either
				await expect(
					removeCarriersByIds([own, id, ownToo]),
				).rejects.toThrow(refusal(id));
			}
		});

		expect(find).not.toHaveBeenCalled();
		expect(removeMultipleByIds).not.toHaveBeenCalled();
	});

	it('refuses ids that are not a list of strings, for every caller, and writes nothing', async () => {
		for (const ctx of [storeA, admin]) {
			await TenantContext.run(ctx, async () => {
				for (const ids of [
					own,
					null,
					[own, 1],
					[own, { $ne: null }],
					[[own]],
				]) {
					await expect(removeCarriersByIds(ids)).rejects.toThrow(
						notAList,
					);
				}
			});
		}

		expect(getOwnCarrier).not.toHaveBeenCalled();
		expect(find).not.toHaveBeenCalled();
		expect(removeMultipleByIds).not.toHaveBeenCalled();
	});

	it('lets a store login remove its own carriers', async () => {
		await TenantContext.run(storeA, async () => {
			await expect(removeCarrier(own)).resolves.toBeUndefined();
			await expect(
				removeCarriersByIds([own, ownToo]),
			).resolves.toBeUndefined();
		});

		expect(remove.mock.calls).toEqual([[own]]);
		expect(removeMultipleByIds.mock.calls).toEqual([[[own, ownToo]]]);
	});

	it('does not check admins and the server: they remove every carrier of the tenant', async () => {
		for (const ctx of [admin, undefined]) {
			const call = async () => {
				await removeCarrier(other);
				// unknown ids are skipped, as before
				await removeCarriersByIds([other, shared, unknown]);
			};

			await (ctx ? TenantContext.run(ctx, call) : call());
		}

		expect(getOwnCarrier).not.toHaveBeenCalled();
		expect(remove.mock.calls).toEqual([[other], [other]]);
		expect(removeMultipleByIds.mock.calls).toEqual([
			[[other, shared]],
			[[other, shared]],
		]);
	});
});

/**
 * A store writes its own usedCarriersIds (warehouse.save; the merchant app's
 * "existing carriers" adds every active carrier there). A carrier that no
 * other store listed was the store's own as soon as it listed it, so any
 * store login could claim a carrier an admin had not assigned to anyone, or
 * that another store registered and no longer lists, and then edit, block or
 * remove it (T-3025). A store's own carriers are now those an admin assigned
 * to it (carriersIds) and those its login registered (ownerWarehouseId).
 *
 * The real WarehousesCarriersService.getOwnCarrier decides here, on stub
 * stores and carriers: store S lists every carrier below in
 * usedCarriersIds, and no other store lists any of them.
 */
describe('CarrierResolver: a carrier a store login only claimed (T-3025)', () => {
	const t = '0000000000000000000000aa';
	const storeS: TenantCtx = {
		tenantId: t,
		actor: { id: 'storeS', role: 'warehouse' },
	};
	/** registered by an admin, assigned to no store */
	const claimed = '5f1e2d3c4b5a69788796a601';
	/** registered by store T's login; store T no longer lists it */
	const claimedFromT = '5f1e2d3c4b5a69788796a602';
	/** registered by store S's login (the merchant app's "new carrier") */
	const owned = '5f1e2d3c4b5a69788796a603';
	/** registered by an admin, who assigned it to store S (carriersIds) */
	const assigned = '5f1e2d3c4b5a69788796a604';
	const refusal = (id: string) =>
		`Not allowed: carrier ${id} is not this store's carrier`;

	const carriers: Record<
		string,
		{ id: string; isDeleted: boolean; ownerWarehouseId?: string }
	> = {
		[claimed]: { id: claimed, isDeleted: false },
		[claimedFromT]: {
			id: claimedFromT,
			isDeleted: false,
			ownerWarehouseId: 'storeT',
		},
		[owned]: { id: owned, isDeleted: false, ownerWarehouseId: 'storeS' },
		[assigned]: { id: assigned, isDeleted: false },
	};
	const store = {
		id: 'storeS',
		isDeleted: false,
		hasRestrictedCarriers: true,
		carriersIds: [assigned],
		usedCarriersIds: [claimed, claimedFromT, owned, assigned],
	};

	let update: jest.Mock;
	let updateStatus: jest.Mock;
	let remove: jest.Mock;
	let removeMultipleByIds: jest.Mock;
	let resolver: CarrierResolver;

	beforeEach(() => {
		update = jest.fn(async (id, updateInput) => ({ id, ...updateInput }));
		updateStatus = jest.fn(async (id, status) => ({ id, status }));
		remove = jest.fn(async () => undefined);
		removeMultipleByIds = jest.fn(async () => undefined);

		const carriersService = {
			update,
			updateStatus,
			remove,
			removeMultipleByIds,
			throwIfNotExists: jest.fn(async () => undefined),
			getCurrent: jest.fn(async (id: string) => carriers[id] ?? null),
			find: jest.fn(async ({ _id }: { _id: { $in: string[] } }) =>
				_id.$in.map((id) => ({ id })),
			),
		};
		const warehousesService = {
			getCurrent: jest.fn(async (id: string) =>
				id === store.id ? store : null,
			),
			// no other store lists any of the carriers
			count: jest.fn(async () => 0),
		};

		resolver = new CarrierResolver(
			carriersService as any,
			{} as any,
			new WarehousesCarriersService(
				carriersService as any,
				warehousesService as any,
				(() => ({})) as any,
			),
		);
	});

	/** Each carrier write of the merchant app on `id`: `done` or its error. */
	const everyWrite = async (id: string) => {
		const outcome = (call: Promise<unknown>) =>
			call.then(
				() => 'done',
				(err: Error) => err.message,
			);

		return {
			updateCarrier: await outcome(
				resolver.updateCarrier(undefined, {
					id,
					updateInput: { firstName: 'Mallory', isActive: false },
				}),
			),
			updateCarrierStatus: await outcome(
				resolver.updateCarrierStatus(undefined, {
					id,
					status: 'Blocked',
				}),
			),
			removeCarrier: await outcome(
				resolver.removeCarrier(undefined, { id }),
			),
			removeCarriersByIds: await outcome(
				resolver.removeCarriersByIds(undefined, { ids: [id] }),
			),
		};
	};

	it('refuses every write of a store login on a carrier it only lists in usedCarriersIds, and writes nothing', async () => {
		await TenantContext.run(storeS, async () => {
			for (const id of [claimed, claimedFromT]) {
				expect(await everyWrite(id)).toEqual({
					updateCarrier: refusal(id),
					updateCarrierStatus: refusal(id),
					removeCarrier: refusal(id),
					removeCarriersByIds: refusal(id),
				});
			}
		});

		expect(update).not.toHaveBeenCalled();
		expect(updateStatus).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		expect(removeMultipleByIds).not.toHaveBeenCalled();
	});

	it('lets a store login write the carriers it registered and those an admin assigned to it', async () => {
		await TenantContext.run(storeS, async () => {
			for (const id of [owned, assigned]) {
				expect(await everyWrite(id)).toEqual({
					updateCarrier: 'done',
					updateCarrierStatus: 'done',
					removeCarrier: 'done',
					removeCarriersByIds: 'done',
				});
			}
		});

		expect(update.mock.calls.map(([id]) => id)).toEqual([owned, assigned]);
		expect(updateStatus.mock.calls.map(([id]) => id)).toEqual([
			owned,
			assigned,
		]);
		expect(remove.mock.calls).toEqual([[owned], [assigned]]);
		expect(removeMultipleByIds.mock.calls).toEqual([
			[[owned]],
			[[assigned]],
		]);
	});
});
