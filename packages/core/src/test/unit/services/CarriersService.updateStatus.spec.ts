import 'reflect-metadata';
import { of } from 'rxjs';
import CarrierStatus from '@modules/server.common/enums/CarrierStatus';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records the writes of
// `updateStatus()`.
const mockDb = {
	update: jest.fn(),
	updateOne: jest.fn(),
	get: jest.fn(),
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
		updateOne(findObject, updateObject) {
			return mockDb.updateOne(findObject, updateObject);
		}
		get(id) {
			return mockDb.get(id);
		}
		getObjectId(id) {
			return `ObjectId(${id})`;
		}
	},
}));
jest.mock('../../../env', () => ({
	env: { CARRIER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/auth', () => ({}));

import { CarriersService } from '../../../services/carriers/CarriersService';

const TENANT = '0000000000000000000000aa';
const CARRIER_A = '00000000000000000000000a';

const carrierA: TenantCtx = {
	tenantId: TENANT,
	actor: { id: CARRIER_A, role: 'carrier' },
};
const staffAdmin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin1', role: 'admin', tenantRole: 'staff' },
};
/** the server's own calls (no login) */
const server: TenantCtx = { tenantId: TENANT };

const onlineOrOffline =
	'Not allowed: a carrier login sets its own status to Online or Offline only';
const blocked = `Not allowed: carrier ${CARRIER_A} is blocked, only an admin unblocks it`;

describe('CarriersService.updateStatus: an admin blocks, a carrier login only starts and stops working (T-3003)', () => {
	let service: CarriersService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (id, obj) => ({ id, ...obj }));
		mockDb.updateOne.mockReset();
		mockDb.updateOne.mockImplementation(async (_find, obj) => ({
			id: CARRIER_A,
			...obj,
		}));
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: CARRIER_A, isDeleted: false }));

		service = new CarriersService((() => ({})) as any);
	});

	const updateStatus = (ctx: TenantCtx, status: unknown) =>
		TenantContext.run(ctx, () =>
			service.updateStatus(CARRIER_A, status as CarrierStatus),
		);

	it('lets admins and the server set any status, Blocked and back', async () => {
		for (const ctx of [staffAdmin, server]) {
			for (const status of [
				CarrierStatus.Blocked,
				CarrierStatus.Online,
				CarrierStatus.Offline,
			]) {
				await expect(updateStatus(ctx, status)).resolves.toEqual({
					id: CARRIER_A,
					status,
				});
			}
		}

		expect(mockDb.update).toHaveBeenCalledTimes(6);
		expect(mockDb.updateOne).not.toHaveBeenCalled();
	});

	it('lets a carrier login go Online and Offline, with a write that matches only a carrier that is not Blocked', async () => {
		for (const status of [CarrierStatus.Online, CarrierStatus.Offline]) {
			await expect(updateStatus(carrierA, status)).resolves.toEqual({
				id: CARRIER_A,
				status,
			});
			expect(mockDb.updateOne).toHaveBeenLastCalledWith(
				{
					_id: `ObjectId(${CARRIER_A})`,
					status: { $ne: CarrierStatus.Blocked },
				},
				{ status },
			);
		}

		expect(mockDb.update).not.toHaveBeenCalled();
	});

	it('refuses a carrier login any other status, Blocked included, and writes nothing', async () => {
		for (const status of [
			CarrierStatus.Blocked,
			3,
			'0',
			undefined,
			{ $ne: 2 },
		]) {
			await expect(updateStatus(carrierA, status)).rejects.toThrow(
				onlineOrOffline,
			);
		}

		expect(mockDb.update).not.toHaveBeenCalled();
		expect(mockDb.updateOne).not.toHaveBeenCalled();
	});

	it('refuses a carrier login while it is Blocked, also when an admin blocked it after the read', async () => {
		// the write matched nothing: the stored status is Blocked
		mockDb.updateOne.mockResolvedValue(null);

		for (const status of [CarrierStatus.Online, CarrierStatus.Offline]) {
			await expect(updateStatus(carrierA, status)).rejects.toThrow(
				blocked,
			);
		}

		expect(mockDb.update).not.toHaveBeenCalled();
	});

	it('still refuses a removed carrier', async () => {
		mockDb.get.mockReturnValue(of({ id: CARRIER_A, isDeleted: true }));

		await expect(
			updateStatus(carrierA, CarrierStatus.Online),
		).rejects.toThrow(`Carrier with id '${CARRIER_A}' does not exists!`);
		await expect(
			updateStatus(staffAdmin, CarrierStatus.Online),
		).rejects.toThrow(`Carrier with id '${CARRIER_A}' does not exists!`);
		expect(mockDb.update).not.toHaveBeenCalled();
		expect(mockDb.updateOne).not.toHaveBeenCalled();
	});
});
