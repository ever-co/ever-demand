import Logger from 'bunyan';
import { inject, injectable, LazyServiceIdentifier } from 'inversify';
import { createEverLogger } from '../../helpers/Log';
import { observableListener, routerName, asyncListener } from '@pyro/io';
import IService from '../IService';
import { concat, Observable, throwError } from 'rxjs';
import { assertOwnStore } from '../../helpers/storeCustomer';
import User from '@modules/server.common/entities/User';
import { OrdersService } from '../orders';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { WarehousesOrdersService } from './WarehousesOrdersService';
import { exhaustMap, map, switchMap, tap, first } from 'rxjs/operators';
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

		return concat(
			null,
			this.warehousesOrdersService.getExistence(warehouseId)
		).pipe(
			exhaustMap(() => {
				return this.ordersService.Model.distinct('user._id', {
					warehouse: warehouseId,
					isDeleted: { $eq: false },
				})
					.lean()
					.exec();
			}),
			map((users: User[]) => {
				return users.map((u) => new User(u));
			})
		);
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
