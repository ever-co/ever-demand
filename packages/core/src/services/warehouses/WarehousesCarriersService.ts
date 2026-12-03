import { inject, injectable, LazyServiceIdentifier } from 'inversify';
import Carrier from '@modules/server.common/entities/Carrier';
import { of, Observable, throwError } from 'rxjs';
import { CarriersService } from '../carriers';
import { WarehousesService } from './WarehousesService';
import Warehouse from '@modules/server.common/entities/Warehouse';
import {
	catchError,
	distinctUntilChanged,
	exhaustMap,
	map,
	switchMap,
} from 'rxjs/operators';
import { routerName, observableListener, asyncListener } from '@pyro/io';
import * as _ from 'lodash';
import IWarehouseCarriersRouter from '@modules/server.common/routers/IWarehouseCarriersRouter';
import { env } from '../../env';
import { AuthService, AuthServiceFactory } from '../auth';
import { isObjectIdHexString } from '../../helpers/objectIds';
import { assertOwnStore } from '../../helpers/storeCustomer';

class NoWarehouseRestrictedCarriersError extends Error {
	constructor() {
		super("Warehouse doesn't have carriers restricted to himself");
	}
}

/**
 * Warehouses Carriers Service
 *
 * @export
 * @class WarehousesCarriersService
 * @implements {IWarehouseCarriersRouter}
 */
@injectable()
@routerName('warehouse-carriers')
export class WarehousesCarriersService implements IWarehouseCarriersRouter {
	private readonly authService: AuthService<Carrier>;

	constructor(
		@inject(new LazyServiceIdentifier(() => CarriersService))
		private readonly carriersService: CarriersService,
		@inject(new LazyServiceIdentifier(() => WarehousesService))
		private readonly warehousesService: WarehousesService,
		@inject('Factory<AuthService>')
		private readonly authServiceFactory: AuthServiceFactory
	) {
		this.authService = this.authServiceFactory({
			role: 'carrier',
			Entity: Carrier,
			saltRounds: env.CARRIER_PASSWORD_BCRYPT_SALT_ROUNDS,
		});
	}

	/**
	 * Get Carriers assigned to given Store
	 * Returns null if !warehouse.hasRestrictedCarriers
	 * @param {String} warehouseId
	 * @returns {Observable<Carrier[] | null>}
	 */
	@observableListener()
	get(warehouseId: Warehouse['id']): Observable<Carrier[] | null> {
		// a store login lists its own store's carriers only (T-3096); checked
		// now, in the context of the call
		try {
			assertOwnStore(warehouseId);
		} catch (error) {
			return throwError(() => error);
		}

		return this.warehousesService.get(warehouseId).pipe(
			map((warehouse) => {
				if (!warehouse.hasRestrictedCarriers) {
					throw new NoWarehouseRestrictedCarriersError();
				}

				return warehouse.usedCarriersIds;
			}),
			distinctUntilChanged((carrierIds1, carrierIds2) => {
				return _.isEqual(carrierIds1.sort(), carrierIds2.sort());
			}),
			exhaustMap((carrierIds) => {
				return this.carriersService.getMultipleByIds(carrierIds);
			}),
			switchMap((carriers) => carriers),
			catchError((err) => {
				if (!(err instanceof NoWarehouseRestrictedCarriersError)) {
					throw err;
				}

				return of(null);
			})
		);
	}

	/**
	 * The carrier `carrierId` when it is a carrier of the store `warehouseId`
	 * and of no other store, else null. Not a socket listener: the callers
	 * check who is asking (updatePassword its token, CarrierResolver the
	 * login) and pass the store of that login.
	 *
	 * A store's own carrier is one an admin assigned to it (its carriersIds
	 * lists the exact id) or one its login registered (the carrier's
	 * ownerWarehouseId, set by CarriersService.register), while the store has
	 * restricted carriers (the merchant app shows no carriers otherwise),
	 * that no other store (not deleted) lists in carriersIds or
	 * usedCarriersIds, and that exists and is not removed.
	 *
	 * Shared carriers (isSharedCarrier) are not refused here: the merchant app
	 * edits that flag on its own carrier. A caller that must refuse them checks
	 * it itself, as updatePassword does.
	 *
	 * A store writes its own usedCarriersIds (warehouse.save; the merchant
	 * app's "existing carriers" adds any active carrier there), so being
	 * listed there gives no right to a carrier: a store could claim any
	 * carrier no other store listed and then edit, re-password or remove it
	 * (T-3025). A store login can not add to its carriersIds
	 * (WarehousesService._save), and the owner is never taken from a client.
	 * A carrier that another store also lists is no one's own.
	 *
	 * @param {Warehouse['id']} warehouseId - the store of the caller's login
	 * @param {Carrier['id']} carrierId
	 * @returns {Promise<Carrier | null>}
	 * @memberof WarehousesCarriersService
	 */
	async getOwnCarrier(
		warehouseId: Warehouse['id'],
		carrierId: Carrier['id']
	): Promise<Carrier | null> {
		if (typeof carrierId !== 'string') {
			return null;
		}

		const warehouse = await this.warehousesService.getCurrent(warehouseId);

		if (
			warehouse == null ||
			warehouse.isDeleted ||
			!warehouse.hasRestrictedCarriers
		) {
			return null;
		}

		const isAssigned = _.includes(warehouse.carriersIds, carrierId);

		// Any other id may be the store's own only as a carrier id: the
		// ObjectId cast of the lookup below throws for anything else.
		if (!isAssigned && !isObjectIdHexString(carrierId)) {
			return null;
		}

		const carrier = await this.carriersService.getCurrent(carrierId);

		// The checks here compare `carrierId` as an exact string against the
		// stores' lists, but getCurrent casts it to an ObjectId, whose hex is
		// case-insensitive. Without this, a store that lists the victim's id
		// in upper case passes them (the victim's store lists it in lower
		// case) and reaches the victim's carrier. Only the canonical id counts.
		if (
			carrier == null ||
			String(carrier.id) !== carrierId ||
			carrier.isDeleted
		) {
			return null;
		}

		if (
			!isAssigned &&
			(carrier.ownerWarehouseId == null ||
				String(carrier.ownerWarehouseId) !== String(warehouse.id))
		) {
			return null;
		}

		// `carrierId` is an entry of the store's carriersIds or the canonical
		// id of a carrier, so a plain id string and safe to put in a query.
		const otherWarehousesListing = await this.warehousesService.count({
			_id: { $ne: warehouse.id },
			$or: [{ carriersIds: carrierId }, { usedCarriersIds: carrierId }],
			isDeleted: { $ne: true },
		});

		if (otherWarehousesListing > 0) {
			return null;
		}

		return carrier;
	}

	/**
	 * Update the password of a carrier that only the calling merchant uses.
	 * Refused unless `token` is a valid merchant ('warehouse') login token,
	 * the carrier is that merchant's own (getOwnCarrier: assigned to it by an
	 * admin or registered by its login, listed by no other merchant, the
	 * canonical id, not removed) and it is not a shared carrier.
	 *
	 * Every refusal throws the same error, so a caller learns nothing about
	 * which check failed.
	 *
	 * @param {Carrier['id']} id
	 * @param {String} password
	 * @param {String} token - the merchant's login token
	 * @returns {Promise<void>}
	 * @memberof WarehousesCarriersService
	 */
	@asyncListener()
	async updatePassword(
		id: Carrier['id'],
		password: string,
		token: string
	): Promise<void> {
		const notAuthorized = () =>
			new Error('Not authorized to update the carrier password');

		const warehouseId = this.authService.getVerifiedId(token, 'warehouse');

		if (warehouseId == null) {
			throw notAuthorized();
		}

		const carrier = await this.getOwnCarrier(warehouseId, id);

		if (carrier == null || carrier.isSharedCarrier) {
			throw notAuthorized();
		}

		await this.authService._savePassword(id, password);
	}
}
