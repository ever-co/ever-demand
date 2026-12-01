import 'reflect-metadata';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `updateCarrier()` and `updateCarrierStatus()` are
// exercised, against stub services.
jest.mock('../../../services/carriers', () => ({ CarriersService: class {} }));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesCarriersService: class {},
}));

import { CarrierResolver } from '../../../graphql/carriers/carrier.resolver';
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
