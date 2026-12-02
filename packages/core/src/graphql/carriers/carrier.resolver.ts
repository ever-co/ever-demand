import { Mutation, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { CarriersService } from '../../services/carriers';
import { default as ICarrier } from '@modules/server.common/interfaces/ICarrier';
import Carrier from '@modules/server.common/entities/Carrier';
import { first, map } from 'rxjs/operators';
import { DevicesService } from '../../services/devices';
import {
	ICarrierRegistrationInput,
	ICarrierLoginResponse,
} from '@modules/server.common/routers/ICarrierRouter';
import CarrierStatus from '@modules/server.common/enums/CarrierStatus';
import Device from '@modules/server.common/entities/Device';
import { throwIfInvalidSkippedOrderIds } from '../../helpers/objectIds';
import {
	mergeGeoLocationUpdate,
	throwIfGeoLocationMergeWithoutStoredLoc,
	throwIfInvalidGeoLocationWrite,
} from '../../helpers/geoLocation';
import { WarehousesCarriersService } from '../../services/warehouses';
import { TenantContext } from '../../tenant/tenant-context';

@Resolver('Carrier')
export class CarrierResolver {
	constructor(
		private readonly _carriersService: CarriersService,
		private readonly _devicesService: DevicesService,
		private readonly _warehousesCarriersService: WarehousesCarriersService
	) {}

	/**
	 * A store login (the merchant app) changes and removes its own carriers
	 * only (WarehousesCarriersService.getOwnCarrier): GraphQLAccessGuard lets
	 * every store login call updateCarrier, updateCarrierStatus, removeCarrier
	 * and removeCarriersByIds, as it cannot see a store's carriers. Admins
	 * change and remove every carrier; a carrier login reaches its own record
	 * only (the guard's `ownRecord`).
	 */
	private async _throwIfNotOwnStoreCarrier(id: string): Promise<void> {
		const actor = TenantContext.actor();

		if (actor?.role !== 'warehouse') {
			return;
		}

		const carrier = await this._warehousesCarriersService.getOwnCarrier(
			actor.id,
			id
		);

		if (carrier == null) {
			throw new Error(
				`Not allowed: carrier ${id} is not this store's carrier`
			);
		}
	}

	@Query('getActiveCarriers')
	async getActiveCarriers(): Promise<Carrier[]> {
		return this._carriersService.getAllActive().pipe(first()).toPromise();
	}

	@Query('getCarriers')
	async getCarriers(
		_,
		{ carriersFindInput, pagingOptions = {} }
	): Promise<Carrier[]> {
		// set default paging options
		if (!pagingOptions || (pagingOptions && !pagingOptions['sort'])) {
			pagingOptions['sort'] = { field: '_createdAt', sortBy: 'desc' };
		}

		const carriers = await this._carriersService.getCarriers(
			carriersFindInput,
			pagingOptions
		);

		return carriers.map((c: ICarrier) => new Carrier(c));
	}

	@Query('getCarrierByUsername')
	async getCarrierByUsername(
		_,
		{ username }: { username: string }
	): Promise<Carrier> {
		return this._carriersService.findOne({
			username,
			isDeleted: { $eq: false },
		});
	}

	@Query('getCarrier')
	async getCarrier(_, { id }: { id: string }): Promise<Carrier> {
		return this._carriersService.get(id).pipe(first()).toPromise();
	}

	/**
	 * Get total amount of Carriers in the system (not deleted)
	 *
	 * @returns {Promise<number>}
	 * @memberof CarrierResolver
	 */
	@Query('getCountOfCarriers')
	async getCountOfCarriers(_, { carriersFindInput }): Promise<number> {
		return this._carriersService.Model.find({
			...carriersFindInput,
			isDeleted: { $eq: false },
		})
			.countDocuments()
			.exec();
	}

	@Mutation('updateCarrierEmail')
	async updateCarrierEmail(_, { id, email }: { id: string; email: string }) {
		return this._carriersService.updateEmail(id, email);
	}

	@Mutation('registerCarrier')
	async registerCarrier(
		_,
		{ registerInput }: { registerInput: ICarrierRegistrationInput }
	): Promise<Carrier> {
		return this._carriersService.register(registerInput);
	}

	@Mutation('updateCarrierStatus')
	async updateCarrierStatus(
		_,
		{ id, status }: { id: string; status: string }
	): Promise<Carrier> {
		await this._throwIfNotOwnStoreCarrier(id);
		return this._carriersService.updateStatus(id, CarrierStatus[status]);
	}

	@Mutation('updateCarrier')
	async updateCarrier(
		_,
		{ id, updateInput }: { id: string; updateInput }
	): Promise<Carrier> {
		throwIfInvalidSkippedOrderIds(updateInput);

		// A partial `geoLocation` is merged into the stored one (dotted `$set`
		// paths), so fields the caller did not send keep their stored values.
		const update = mergeGeoLocationUpdate(updateInput);
		throwIfInvalidGeoLocationWrite(update);

		await this._throwIfNotOwnStoreCarrier(id);
		const carrier = await this._carriersService.throwIfNotExists(id);
		throwIfGeoLocationMergeWithoutStoredLoc(update, carrier);
		return this._carriersService.update(id, update);
	}

	@Mutation('removeCarrier')
	async removeCarrier(_, { id }: { id: string }): Promise<void> {
		await this._throwIfNotOwnStoreCarrier(id);
		await this._carriersService.throwIfNotExists(id);
		return this._carriersService.remove(id);
	}

	@Mutation('removeCarriersByIds')
	async removeCarriersByIds(_, { ids }: { ids: string[] }): Promise<void> {
		if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
			throw new Error('Not allowed: ids must be a list of carrier ids');
		}

		// A store login removes its own carriers only: every id is checked
		// before anything is written, so one that is not refuses the call.
		for (const id of new Set(ids)) {
			await this._throwIfNotOwnStoreCarrier(id);
		}

		const carriers = await this._carriersService.find({
			_id: { $in: ids },
			isDeleted: { $eq: false },
		});

		const carriersIds = carriers.map((d) => d.id);

		return this._carriersService.removeMultipleByIds(carriersIds);
	}

	/** Guarded like `devices` (GRAPHQL_FIELD_ACCESS): the ids lead to the push channels. */
	@ResolveField('devicesIds')
	getDevicesIds(parent: { devicesIds?: string[] }): string[] {
		return parent?.devicesIds ?? [];
	}

	@ResolveField('devices')
	async getDevices(_carrier: ICarrier): Promise<Device[]> {
		const carrier = new Carrier(_carrier);

		return this._devicesService
			.getMultiple(carrier.devicesIds)
			.pipe(
				map((devices) => devices.filter((d) => !d.isDeleted)),
				first()
			)
			.toPromise();
	}

	@Mutation('carrierLogin')
	async carrierLogin(
		_,
		{ username, password }: { username: string; password: string }
	): Promise<ICarrierLoginResponse> {
		return this._carriersService.login(username, password);
	}

	@Mutation('updateCarrierPassword')
	async updateCarrierPassword(
		_,
		{
			id,
			password,
		}: { id: Carrier['id']; password: { current: string; new: string } }
	): Promise<void> {
		return this._carriersService.updatePassword(id, password);
	}
}
