import Logger from 'bunyan';
import { inject, injectable, LazyServiceIdentifier } from 'inversify';
import { createEverLogger } from '../../helpers/Log';
import { observableListener, routerName, asyncListener } from '@pyro/io';
import IService from '../IService';
import { concat, Observable, of, throwError } from 'rxjs';
import { assertOwnStore } from '../../helpers/storeCustomer';
import { getModel } from '@pyro/db-server/model';
import User from '@modules/server.common/entities/User';
import { OrdersService } from '../orders';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { WarehousesOrdersService } from './WarehousesOrdersService';
import { switchMap, first } from 'rxjs/operators';
import IWarehouseUsersRouter from '@modules/server.common/routers/IWarehouseUsersRouter';
import { WarehousesService } from './WarehousesService';

/**
 * Warehouses Customers Service
 *
 * @export
 * @class WarehousesUsersService
 * @implements {IService}
 * @implements {IWarehouseUsersRouter}
 */
@injectable()
@routerName('warehouse-users')
export class WarehousesUsersService implements IService, IWarehouseUsersRouter {
	protected log: Logger = createEverLogger({
		name: 'warehousesUsersService',
	});

	constructor(
		@inject(new LazyServiceIdentifier(() => WarehousesOrdersService))
		private readonly warehousesOrdersService: WarehousesOrdersService,
		@inject(new LazyServiceIdentifier(() => OrdersService))
		private readonly ordersService: OrdersService,
		@inject(new LazyServiceIdentifier(() => WarehousesService))
		private readonly _warehousesService: WarehousesService
	) {}

	/**
	 * Returns the customers who made orders from the given Store
	 * @param {String} warehouseId
	 * @returns {Observable<User[]>}
	 */
	@observableListener()
	get(warehouseId: Warehouse['id']): Observable<User[]> {
		// a store login lists its own store's customers only (T-3096); checked
		// now, in the context of the call
		try {
			assertOwnStore(warehouseId);
		} catch (error) {
			return throwError(() => error);
		}

		// the first emission lists the customers now, then again on every change
		// of the store's orders
		return concat(
			of(null),
			this.warehousesOrdersService.getExistence(warehouseId)
		).pipe(
			// switchMap, not exhaustMap: an order change while a read is pending
			// must not be dropped, and only the newest read is emitted
			switchMap(() => this.getStoreCustomers(warehouseId))
		);
	}

	/**
	 * The customers with an order (not deleted) at the store. The orders hold
	 * a copy of the customer, so the ids are read from them and the customers
	 * from the users collection.
	 */
	private async getStoreCustomers(warehouseId: Warehouse['id']): Promise<User[]> {
		const ids = await this.ordersService.Model.distinct('user._id', {
			warehouse: warehouseId,
			isDeleted: { $eq: false },
		}).exec();

		if (ids.length === 0) {
			return [];
		}

		// the tenant plugin limits the query to the tenant of the call
		const users: object[] = await (getModel(User) as any)
			.find({ _id: { $in: ids }, isDeleted: { $eq: false } })
			.lean()
			.exec();

		return users.map((u) => new User(u as any));
	}

	/**
	 * Returns the customers who made orders from from the given Store
	 *
	 * @param {Warehouse['id']} warehouseId
	 * @returns {Promise<User[]>}
	 * @memberof WarehousesUsersService
	 */
	@asyncListener()
	async getPromise(warehouseId: Warehouse['id']): Promise<User[]> {
		assertOwnStore(warehouseId);
		await this._warehousesService.throwIfNotExists(warehouseId);
		return this.get(warehouseId).pipe(first()).toPromise();
	}
}
